/** Fictional seed library. Entirely local literals, with no workspace, person or document input. */
const tickets = [
  ["Catálogo", "Exportar o catálogo de sementes em CSV."],
  ["Catálogo", "Filtrar sementes pela cor da flor."],
  ["Catálogo", "Importar o CSV gerado pelo primeiro pedido."],
  ["Catálogo", "Ordenar espécies pelo nome científico."],
  ["Catálogo", "Exibir a época de floração."],
  ["Catálogo", "Pesquisar sementes pelo nome popular.", "Imprimir etiquetas de identificação."],
  ["Horta", "Desenhar o mapa dos canteiros.", "Calcular a área de plantio."],
  ["Horta", "Registrar a profundidade de cada vaso."],
  ["Clima", "Mostrar a previsão de geada."],
  ["Clima", "Traçar o histórico de chuva."],
  ["Clima", "Destacar os dias de sol intenso."],
  ["Colheita", "Somar o peso da colheita."],
  ["Colheita", "Separar os lotes por safra."],
  ["Oficinas", "Listar as oficinas de jardinagem."],
  ["Oficinas", "Exibir vagas por turma."],
  ["Visitas", "Descrever a trilha das orquídeas."],
  ["Visitas", "Mostrar o horário de visita ao viveiro de bromélias."],
] as const

export function godOutcomes() {
  const outcomes = tickets.flatMap(([group, ...requests], i) => requests.map((quote, j) => ({
    ticket: i + 1, key: `t${i + 1}-${j + 1}`, group, quote,
    // Campaign prompts end the sibling title list with a period. Keep titles distinct from source quotes.
    title: `${quote.slice(0, -1)} (${group})`,
  })))
  const lines = tickets.map(([group, ...requests], i) =>
    (tickets[i - 1]?.[0] === group ? "" : `Grupo ${group}\n`) + `${i + 1}. ${requests.join(" ")}`)
  const tail = lines.pop()!
  const intro = "Faça todos os pedidos abaixo para a biblioteca fictícia de sementes. Cada resultado tem entrega própria.\n"
  const context = [
    "A turma usa a coleção didática de um jardim fictício, aberto para visitas pela manhã.",
    "As fichas de exemplo têm nomes populares e científicos, datas e indicação do canteiro.",
    "O viveiro fica ao lado do pátio da escola e tem uma estante com vasos de tamanhos diferentes.",
    "Nos encontros da primavera, cada equipe observa o desenvolvimento de uma variedade.",
    "As amostras da exposição de outono vêm da horta experimental próxima à biblioteca.",
  ]
  const prefix = intro + lines.map((line, i) => line + "\n" + context.map((_, j) =>
    context[(i + j) % context.length]).join(" ")).join("\n")
  const divider = "\nReferência da coleção didática "
  const space = 8423 - prefix.length - divider.length - tail.length - 1
  const samples = "ipê, manacá, violeta, jasmim, lírio, "
  const text = prefix + divider + samples.repeat(Math.floor(space / samples.length)) + "·".repeat(space % samples.length) + "\n" + tail
  const answer = (note: string) => ({
    reply: "Pedidos da biblioteca.", asks: false, notes: [{ id: note, became: "quest" }],
    coverage: { complete: true, items: outcomes.map(({ key, group, quote }) => ({ key, group, quote, note })) },
    quests: outcomes.map(({ key, title, quote, group, ticket }) => ({
      title, goal: quote, notes: [note], campaign: group, items: [key], after: ticket === 3 ? [1] : [],
    })),
  })
  return { text, outcomes, answer }
}
