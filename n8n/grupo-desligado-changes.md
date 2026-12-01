# Aplicar no n8n: grupo desligado não recebe

Conserto do defeito em que um grupo **desligado no site** continuava recebendo quando
estava na lista salva de um público. Era o caso do Programa 360: o público guardava 13
grupos, 6 já desligados, e os 6 recebiam toda segunda (`resultado: total 13, enviados 13`).

Os arquivos `.workflow.json` deste diretório já estão consertados, mas **o workflow que
roda é o da sua instância** — ele só muda quando você aplicar lá. Importar o JSON inteiro
por cima substituiria posições, webhook e credenciais, então o caminho seguro é trocar
**dois nós** em cada workflow.

Faça primeiro numa cópia do workflow, rode uma vez e confira o resultado. Só então aplique
no original.

---

## Workflow `[Campanha Agendada]`

### 1. Nó **"Buscar grupos ativos"** — passar a trazer o cadastro inteiro

O nó buscava só os grupos ligados. Agora precisa trazer todos, com a coluna `ativo`: é a
única forma de o código seguinte separar "grupo desligado" (não recebe) de "grupo que nem
está no cadastro" (recebe).

No campo **URL**, troque o final:

| | |
|---|---|
| antes | `/rest/v1/groups?select=group_id&ativo=eq.true` |
| depois | `/rest/v1/groups?select=group_id,ativo` |

A URL completa fica:

```
={{ $('Config').first().json.supabaseUrl }}/rest/v1/groups?select=group_id,ativo
```

O **nome do nó continua "Buscar grupos ativos"** de propósito: outros nós o chamam por
esse nome, e renomear quebraria as referências.

### 2. Nó **"Preparar envio"** — conferir a lista contra o cadastro

Substitua todo o código por:

```js
const c = $('Reler campanha').first().json;
// O nó "Buscar grupos ativos" traz o cadastro INTEIRO (ligados e desligados): é a
// única forma de separar "grupo desligado" de "grupo que nem está no cadastro".
const norm = (v) => String(v == null ? '' : v).trim().replace(/@g\.us$/i, '').replace(/-group$/i, '');
const linhasCadastro = $('Buscar grupos ativos').all().map(i => i.json);
const cadastro = new Map();
for (const g of linhasCadastro) {
  const k = norm(g.group_id);
  if (!k) continue;
  // Cadastro em duplicidade (`120-group` e `120@g.us` sao o MESMO grupo do WhatsApp):
  // basta uma das linhas ligada para o grupo estar ligado.
  cadastro.set(k, cadastro.get(k) === true ? true : !!g.ativo);
}
const ligados = linhasCadastro.filter(g => g.ativo).map(g => g.group_id).filter(Boolean);
// Grupo desligado no site NAO recebe, mesmo estando na lista salva de um publico:
// desligar e um pedido recente de parar, a lista salva e uma escolha antiga.
// Um id fora do cadastro continua indo — foi escolha explicita de alguem.
const soLigados = (ids) => ids.filter(id => { const k = norm(id); return !cadastro.has(k) || cadastro.get(k) === true; });
const aud = c.audiences;
const group_ids = (Array.isArray(c.group_ids) && c.group_ids.length)
  ? soLigados(c.group_ids)
  : (aud && aud.tipo === 'manual' && Array.isArray(aud.group_ids) && aud.group_ids.length)
  ? soLigados(aud.group_ids)
  : ligados;
const cfg = $('Config').first().json;
return [{ json: {
  id: c.id,
  texto: c.mensagem,
  tipo: c.tipo,
  midia_url: c.midia_url || '',
  mencionar_todos: c.mencionar_todos ? 'sim' : 'nao',
  group_ids,
  supabaseUrl: cfg.supabaseUrl,
  supabaseKey: cfg.supabaseKey,
} }];
```

---

## Workflow `[Campanhas Avulsas]`

### 1. Nó **"Buscar grupos ativos"**

Mesma troca de URL da seção anterior.

### 2. Nó **"Preparar lote"**

Substitua todo o código por:

```js
const campaigns = $('Buscar campanhas due').all().map(i => i.json).filter(c => c && c.id);
// O nó "Buscar grupos ativos" traz o cadastro INTEIRO (ligados e desligados): é a
// única forma de separar "grupo desligado" de "grupo que nem está no cadastro".
const norm = (v) => String(v == null ? '' : v).trim().replace(/@g\.us$/i, '').replace(/-group$/i, '');
const linhasCadastro = $('Buscar grupos ativos').all().map(i => i.json);
const cadastro = new Map();
for (const g of linhasCadastro) {
  const k = norm(g.group_id);
  if (!k) continue;
  // Cadastro em duplicidade (`120-group` e `120@g.us` sao o MESMO grupo do WhatsApp):
  // basta uma das linhas ligada para o grupo estar ligado.
  cadastro.set(k, cadastro.get(k) === true ? true : !!g.ativo);
}
const ligados = linhasCadastro.filter(g => g.ativo).map(g => g.group_id).filter(Boolean);
// Grupo desligado no site NAO recebe, mesmo estando na lista salva de um publico:
// desligar e um pedido recente de parar, a lista salva e uma escolha antiga.
// Um id fora do cadastro continua indo — foi escolha explicita de alguem.
const soLigados = (ids) => ids.filter(id => { const k = norm(id); return !cadastro.has(k) || cadastro.get(k) === true; });
const cfg = $('Config').first().json;

return campaigns.map(c => {
  const aud = c.audiences;
  const group_ids = (Array.isArray(c.group_ids) && c.group_ids.length)
    ? soLigados(c.group_ids)
    : (aud && aud.tipo === 'manual' && Array.isArray(aud.group_ids) && aud.group_ids.length)
    ? soLigados(aud.group_ids)
    : ligados;
  return { json: {
    id: c.id,
    texto: c.mensagem,
    tipo: c.tipo,
    midia_url: c.midia_url || '',
    mencionar_todos: c.mencionar_todos ? 'sim' : 'nao',
    group_ids,
    supabaseUrl: cfg.supabaseUrl,
    supabaseKey: cfg.supabaseKey,
  } };
});
```

---

## Como conferir que funcionou

Rode o nó **"Preparar envio"** (ou "Preparar lote") uma vez e olhe o `group_ids` que ele
devolve: ele tem que ser **menor** que a lista do público quando houver grupo desligado.

Para o Programa 360, com o cadastro de hoje, o número certo é **7** — eram 13.

Depois do disparo, o `resultado` da campanha no banco mostra o mesmo: `total: 7`.

## O que NÃO mudou

Um `group_id` que não está no cadastro continua sendo enviado. Isso é intencional: veio de
uma escolha explícita de alguém, e sumir em silêncio seria pior do que tentar. O que passou
a valer é só o **desligado**, que é um pedido recente de parar.
