# TotemSim — Simulador de Totem de Triagem Digital (NOVALE)

**Ambiente de simulação. Todos os dados são fictícios. Não insira dados reais.**

Totem de triagem + prontuário de triagem + portal do cidadão (MeuProntuário Saúde — SIMULADOR) + CRM com fila de atendimento.
São três arquivos, sem framework e sem etapa de build.

| Arquivo | O que é |
|---|---|
| `schema.sql` | Tabelas do Postgres e dados fictícios. É idempotente: pode rodar de novo sem problema. **Rode primeiro.** |
| `api-index.ts` | Backend (Supabase Edge Function, Deno). Usa uma URL só, e a ação vai no corpo da requisição. |
| `index.html` | A interface inteira: totem, portal, CRM, painel e admin. |

## Como colocar no ar

1. **Banco:** no Supabase, abra o SQL Editor, cole o `schema.sql` e rode.
2. **Backend:** publique a função com o nome `api`:
   ```bash
   mkdir -p supabase/functions/api
   cp api-index.ts supabase/functions/api/index.ts
   supabase functions deploy api --no-verify-jwt
   ```
   O `--no-verify-jwt` é obrigatório, porque a chave `sb_publishable_…` não é um JWT. No painel do Supabase, ele equivale a desligar *Enforce JWT verification* nas configurações da função.
   A função conecta direto no Postgres pela variável `SUPABASE_DB_URL`, que o Supabase já fornece. Não há segredo para configurar.
3. **Interface:** abra ou publique o `index.html`. O endereço da função e a chave pública ficam no topo do script (`API_URL` e `API_KEY`).

## Rotas

| Rota | Tela |
|---|---|
| `#/totem` | Totem em modo quiosque. Um toque longo no logo abre o menu do operador (cenário, valor manual, modo rápido, ID do totem). Você também pode fixar o totem pela URL: `#/totem?totem=TOT-UBS01-03`. |
| `#/meu-prontuario` | Portal do cidadão. |
| `#/crm` | Recepção, enfermagem, médico(a) e gestor(a). |
| `#/painel` | TV da sala de espera. Clique uma vez em "ativar o som". |
| `#/admin` | Configurações, regras, limiares, simulação, reset e exportação FHIR. |

No computador, cada tela aparece dentro do seu equipamento: o totem com sensores e balança, o app do cidadão num smartphone, o CRM num monitor e o painel numa TV. O botão **Ver sem o equipamento**, no canto inferior esquerdo, mostra a tela cheia. Em telas estreitas, como a de um celular de verdade, a moldura some sozinha.

Abas do mesmo navegador sincronizam na hora pelo BroadcastChannel. Aparelhos diferentes atualizam a cada 1,5 a 3 segundos.

## Contas de teste

**Cidadãos.** A senha de todos é `teste123`. No totem, o login usa CPF + data de nascimento.

| Nome | CPF (TESTE) | Nascimento | Caso |
|---|---|---|---|
| Antônia Ferreira Lima | 999.000.001-88 | 14/03/1942 | 84 anos, hipertensa, 80+ |
| Carlos Eduardo Nunes | 999.000.002-69 | 20/05/1963 | 63 anos, diabético, febre (amarelo) |
| Juliana Martins Rocha | 999.000.003-40 | 02/08/1997 | Gestante de 32 semanas |
| Marcos Vinícius Souza | 999.000.004-20 | 11/01/1985 | IMC 36, obeso (automático) |
| Pedro Henrique Alves | 999.000.005-01 | 30/06/1991 | Dor no peito + taquicardia (laranja) |
| Lúcia Helena Barros | 999.000.006-92 | 17/02/1974 | Cadeirante (PcD) |
| Rafael Costa Pinto | 999.000.007-73 | 09/04/2007 | TEA |
| Fernanda Oliveira Dias | 999.000.008-54 | 25/09/1993 | Bebê de 8 meses (criança de colo) |
| Bruno Teixeira Gomes | 999.000.009-35 | 03/03/1999 | Doou sangue há 40 dias |
| Paula Regina Campos | 999.000.010-79 | 12/07/1981 | Lactante |
| João Batista Moreira | 999.000.011-50 | 05/10/1988 | Muleta pós-fratura (mobilidade reduzida) |
| Gabriel Santos Ribeiro | 999.000.012-30 | 01/12/1996 | Sem prioridade, tosse (verde) |
| Mariana Lopes Freitas | 999.000.013-11 | 15/05/2002 | Sem prioridade, renovação de receita (azul) |
| Ricardo Almeida Cruz | 999.000.014-00 | 20/11/1979 | Sem prioridade, dor abdominal 8/10 (amarelo) |
| **Alice Andrade** (nome social; civil: Roberto Silva Andrade) | 999.000.015-83 | 22/04/1990 | Sem prioridade (verde) |
| Sebastião Rodrigues Melo | 999.000.016-64 | 08/08/1955 | 71 anos, hipertenso, 60+ |
| Helena Duarte Prado | 999.000.017-45 | 30/01/1959 | 67 anos, asma, SpO₂ 93 % (amarelo) |

**Equipe.** A senha de todos é `demo123`.

| Login | Perfil |
|---|---|
| `recepcao` | Recepção |
| `enfermagem` | Enfermagem |
| `medico1` | Médica, consultório 1 |
| `medico2` | Médico, consultório 2 |
| `gestor` | Gestor(a) |
| `farmacia` | Farmácia (retirada de medicamentos) |
| `admin` | Administrador (pode tudo e acessa `#/admin`) |

## Roteiro de demonstração (5 minutos)

1. Em `#/admin`, clique em **Popular demonstração**. Isso coloca 16 pacientes na fila e cria o histórico. Depois abra `#/crm` (medico1), `#/painel` e `#/totem` em abas separadas.
2. No CRM, mostre a ordem da fila:
   - Pedro (laranja, 35 anos) está no topo.
   - Antônia (80+, verde) está à frente dos verdes gerais.
   - Bruno (doador) está atrás dos outros prioritários verdes e à frente do geral.
3. No totem, entre com Gabriel (CPF 999.000.012-30, nascimento 01/12/1996). Ele fica fora da demonstração de propósito. Responda o questionário e faça as medições. Para acelerar, um toque longo no logo dá acesso ao **modo rápido**. A senha aparece no CRM em menos de 1 segundo.
4. No CRM da enfermagem, confirme a cor ou reclassifique. Para reclassificar, a justificativa é obrigatória e fica na auditoria.
5. No CRM do médico, clique em **Chamar próximo**. O painel mostra e fala a senha. Abra a triagem completa e o ECG, preencha o SOAP e o CID-10 e clique em **Finalizar**.
6. Em `#/meu-prontuario`, entre com o mesmo paciente (senha `teste123`). A consulta aparece na linha do tempo, junto com os gráficos, o autorregistro, os consentimentos e o histórico de acesso.
7. Como gestor, mostre o tempo médio por cor, o volume por hora, o percentual de prioritários, os totens ativos, o mapa de calor de sintomas e a auditoria.

## Prescrição, sala de medicação e farmácia (v6)

1. Na consulta, o médico prescreve cada medicamento com via, posologia, quantidade e **destino**:
   - **Na unidade:** o paciente vai para a fila da **sala de medicação**. A enfermagem atende pela aba *Sala de medicação* do CRM, chama, administra e registra lote e observação.
   - **Farmácia:** o paciente vai para a fila da **farmácia** para retirar os remédios de uso em casa. O login `farmacia` atende, chama, entrega e registra lote, validade e quantidade.
2. Se houver as duas coisas, a farmácia só libera depois que a medicação na unidade termina.
3. As duas filas seguem a mesma regra: risco, depois preferência legal, depois hora do pedido. O painel chama com o local: "Sala de medicação" ou "Farmácia — guichê 1".
4. **Segurança:** se a prescrição bate com uma alergia declarada no totem (por exemplo, dipirona para quem é alérgico a dipirona), o sistema avisa o médico. Se ele mantiver a prescrição, isso fica na auditoria.
5. O app do cidadão mostra o **próximo passo** ("Dirija-se à sala de medicação", "Retire seus remédios na farmácia"). O registro mostra o que foi administrado e o que foi entregue.
6. O FHIR exporta MedicationRequest, MedicationAdministration e MedicationDispense.
7. "Popular demonstração" já deixa Carlos e Helena atendidos, com medicação na unidade e receita para a farmácia.

## Regra da fila (backend)

1. **Risco clínico vem primeiro.** Vermelho e laranja passam à frente de qualquer critério.
2. **Na mesma cor, vale a preferência legal**, em quatro níveis:
   - A: pessoa idosa 80+
   - B: demais prioritários (60+, PcD, TEA, gestante, lactante, criança de colo, obeso, mobilidade reduzida)
   - C: doador de sangue
   - D: atendimento geral
3. **No mesmo nível, vale a ordem de chegada** (horário do check-in).
4. **Antiestagnação:** quem passou do tempo máximo da sua cor vai para o topo da cor, e o card pisca.
5. **Modo intercalar (opcional):** por exemplo, 2 preferenciais para cada 1 geral, dentro da cor.

Todo limiar clínico é parâmetro de demonstração, **não validado clinicamente**. O totem não substitui a avaliação médica nem o acolhimento humanizado.
