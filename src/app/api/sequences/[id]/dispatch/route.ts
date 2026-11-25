import { NextResponse } from 'next/server';
import { createServerClient } from '@/lib/supabase/server';
import { readJson } from '@/lib/http';
import { isCategoria } from '@/lib/categories';
import { lerTelegramChatIds } from '@/lib/campaign-row';
import { idDaConexaoTelegram } from '@/lib/dispatch/telegram-worker';
import {
  computeStepEnviarEm,
  midiaDoPasso,
  renderTemplate,
  formatHora,
  formatData,
  diaSemana,
} from '@/lib/sequence';
import type { Sequence, SequenceStep } from '@/lib/types';

const DATA_RE = /^\d{4}-\d{2}-\d{2}$/;
const HORA_RE = /^\d{2}:\d{2}$/;

interface Aula {
  data: string;
  hora: string;
  tema: string;
  /** Arte desta aula. Substitui a mídia dos passos de imagem; vazio = usa a do roteiro. */
  midia_url: string | null;
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = await readJson<{
    aulas?: unknown;
    data?: unknown;
    hora?: unknown;
    tema?: unknown;
    categoria?: unknown;
    audience_id?: unknown;
    group_ids?: unknown;
    telegram_chat_ids?: unknown;
    sem_whatsapp?: unknown;
  }>(req);
  if (!parsed.ok) return parsed.res;
  const body = parsed.data;

  // Back-compat: a antiga forma de body { data, hora, tema } (uma aula só) vira
  // aulas:[{data,hora,tema}]. Só entra nesse ramo quando `aulas` não veio no body.
  const rawAulas: unknown[] = Array.isArray(body.aulas)
    ? body.aulas
    : body.data !== undefined || body.hora !== undefined || body.tema !== undefined
      ? [{ data: body.data, hora: body.hora, tema: body.tema }]
      : [];

  const errors: { field: string; message: string }[] = [];
  if (rawAulas.length === 0) {
    errors.push({ field: 'aulas', message: 'Informe ao menos uma aula.' });
  }

  const aulas: Aula[] = rawAulas.map((raw, i) => {
    const a = (raw ?? {}) as {
      data?: unknown;
      hora?: unknown;
      tema?: unknown;
      midia_url?: unknown;
    };
    const data = typeof a.data === 'string' ? a.data : '';
    const hora = typeof a.hora === 'string' ? a.hora : '';
    const tema = typeof a.tema === 'string' ? a.tema.trim() : '';
    if (!DATA_RE.test(data)) {
      errors.push({ field: `aulas[${i}].data`, message: 'Data da aula inválida (YYYY-MM-DD).' });
    }
    if (!HORA_RE.test(hora)) {
      errors.push({ field: `aulas[${i}].hora`, message: 'Hora da aula inválida (HH:MM).' });
    }
    if (!tema) {
      errors.push({ field: `aulas[${i}].tema`, message: 'Informe o tema da aula.' });
    }
    return {
      data,
      hora,
      tema,
      midia_url: typeof a.midia_url === 'string' && a.midia_url ? a.midia_url : null,
    };
  });
  // Canais. Sem nada disso no corpo, segue exatamente como antes: só WhatsApp.
  const telegramIds = lerTelegramChatIds(body.telegram_chat_ids);
  if (telegramIds === false) {
    errors.push({ field: 'telegram', message: 'Lista de chats do Telegram inválida.' });
  }
  const semWhatsApp = body.sem_whatsapp === true;
  if (semWhatsApp && !(telegramIds && telegramIds.length)) {
    errors.push({
      field: 'telegram',
      message: 'Sem WhatsApp, escolha pelo menos um grupo ou canal do Telegram.',
    });
  }
  if (errors.length) return NextResponse.json({ errors }, { status: 400 });

  const supabase = createServerClient();

  // Só Telegram: as campanhas saem pela conexão do bot. É isso que as tira do
  // alcance do n8n, que pega toda campanha sem conexão e, sem grupos marcados,
  // manda para TODOS os grupos do WhatsApp.
  let connectionId: string | null = null;
  if (semWhatsApp) {
    connectionId = await idDaConexaoTelegram(supabase);
    if (!connectionId) {
      return NextResponse.json(
        { error: 'O Telegram ainda não foi instalado no banco (migration 0026).' },
        { status: 500 },
      );
    }
  }
  const { data: seq, error: seqErr } = await supabase
    .from('sequences')
    .select('*')
    .eq('id', id)
    .maybeSingle();
  if (seqErr) return NextResponse.json({ error: seqErr.message }, { status: 500 });
  if (!seq) return NextResponse.json({ error: 'Sequência não encontrada.' }, { status: 404 });

  const sequence = seq as Sequence;
  const steps: SequenceStep[] = Array.isArray(sequence.steps) ? sequence.steps : [];
  const categoria = isCategoria(body.categoria) ? body.categoria : sequence.categoria;
  // Sem WhatsApp, o destino de WhatsApp é descartado: um group_ids esquecido aqui
  // viraria envio real se a campanha voltasse a cair no n8n.
  const audienceId = semWhatsApp ? null : ((body.audience_id as string | null) ?? null);
  const groupIds =
    !semWhatsApp && Array.isArray(body.group_ids) && body.group_ids.length
      ? (body.group_ids as string[])
      : null;

  const nowMs = Date.now();
  const total = steps.length;

  let puladasTotal = 0;
  const rows: Record<string, unknown>[] = [];
  const porAula: { data: string; tema: string; criadas: number; puladas: number }[] = [];

  for (const aula of aulas) {
    const vars = {
      tema: aula.tema,
      hora: formatHora(aula.hora),
      data: formatData(aula.data),
      diasemana: diaSemana(aula.data),
    };
    let criadasAula = 0;
    let puladasAula = 0;
    for (const step of steps) {
      const enviar_em = computeStepEnviarEm(aula.data, aula.hora, step);
      // Não agenda passo no passado — o cron não reprocessa horários já vencidos.
      if (new Date(enviar_em).getTime() <= nowMs) {
        puladasAula += 1;
        continue;
      }
      rows.push({
        nome: `${sequence.nome} — ${aula.tema} (${step.ordem + 1}/${total})`,
        tipo: step.tipo,
        categoria,
        mensagem: renderTemplate(step.mensagem, vars),
        midia_url: midiaDoPasso(step, aula.midia_url),
        mencionar_todos: step.mencionar_todos,
        audience_id: audienceId,
        group_ids: groupIds,
        enviar_em,
        status: 'agendada',
        // As colunas novas só vão quando há Telegram: assim o disparo de WhatsApp
        // continua funcionando num banco sem a migration 0026.
        ...(connectionId ? { connection_id: connectionId } : {}),
        ...(telegramIds ? { telegram_chat_ids: telegramIds } : {}),
      });
      criadasAula += 1;
    }
    puladasTotal += puladasAula;
    porAula.push({ data: aula.data, tema: aula.tema, criadas: criadasAula, puladas: puladasAula });
  }

  let criadas: unknown[] = [];
  if (rows.length) {
    const { data: inserted, error } = await supabase.from('campaigns').insert(rows).select();
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    criadas = inserted ?? [];
  }

  // Não dispara o webhook n8n aqui — o cron dispatcher de 1 min pega as campanhas 'agendada'
  // nos horários certos (mesmo mecanismo dos agendamentos normais).
  return NextResponse.json({ criadas, puladas: puladasTotal, porAula }, { status: 201 });
}
