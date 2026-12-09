-- =====================================================================
-- schema.sql — Simulador de Totem de Triagem + Prontuário + CRM de Fila
-- NOVALE · Ambiente de SIMULAÇÃO — DADOS FICTÍCIOS
--
-- Idempotente: pode rodar quantas vezes quiser (CREATE ... IF NOT EXISTS,
-- ADD COLUMN IF NOT EXISTS, INSERT ... ON CONFLICT DO NOTHING).
-- Rode ANTES de publicar o backend (api-index.ts).
--
-- REGRA: toda coluna com letra maiúscula vai entre aspas ("pacienteId").
-- Sem aspas o Postgres rebaixa para minúsculas (pacienteid) e o código
-- não encontra a coluna.
--
-- Segurança: RLS ligado em todas as tabelas e SEM políticas. Assim a
-- chave pública (anon) que fica no index.html não lê nada pela API REST
-- do Supabase. Só o backend (conexão direta SUPABASE_DB_URL) acessa.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Patient — cadastro nacional FICTÍCIO (Portal do Governo — SIMULADOR)
-- ---------------------------------------------------------------------
create table if not exists pacientes (
  id                uuid primary key default gen_random_uuid(),
  cpf               text not null unique,          -- fictício, dígitos válidos, marcado TESTE
  "dataNascimento"  date not null,
  "nomeCivil"       text not null,
  "nomeSocial"      text,
  sexo              text not null check (sexo in ('F','M','I')),
  cns               text not null unique,          -- CNS fictício (15 dígitos)
  municipio         text not null,
  telefone          text not null,                 -- já mascarado
  confiabilidade    text not null default 'basico' check (confiabilidade in ('basico','verificado','confiavel')),
  "senhaHash"       text not null,                 -- sha-256 da senha fictícia
  "perfilDemo"      jsonb not null default '{}'::jsonb, -- respostas usadas pelo gerador de chegadas
  teste             boolean not null default true,
  "criadoEm"        timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- Equipe da unidade (CRM / Admin)
-- ---------------------------------------------------------------------
create table if not exists usuarios (
  id           uuid primary key default gen_random_uuid(),
  login        text not null unique,
  nome         text not null,
  perfil       text not null check (perfil in ('recepcao','enfermagem','medico','gestor','admin')),
  "senhaHash"  text not null,
  consultorio  text,
  ativo        boolean not null default true,
  "criadoEm"   timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- Sessões (cidadão no totem/portal e equipe no CRM)
-- ---------------------------------------------------------------------
create table if not exists sessoes (
  token       text primary key,
  tipo        text not null check (tipo in ('cidadao','equipe')),
  "refId"     uuid not null,
  perfil      text,
  origem      text,
  "criadoEm"  timestamptz not null default now(),
  "expiraEm"  timestamptz not null
);
create index if not exists sessoes_expira_idx on sessoes ("expiraEm");

-- ---------------------------------------------------------------------
-- Configuração (uma linha 'geral'; o backend completa com os padrões)
-- ---------------------------------------------------------------------
create table if not exists config (
  chave           text primary key,
  valor           jsonb not null default '{}'::jsonb,
  "atualizadoEm"  timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- Totens da unidade
-- ---------------------------------------------------------------------
create table if not exists totens (
  id              text primary key,
  nome            text not null,
  unidade         text not null,
  ativo           boolean not null default true,
  "ultimoSinal"   timestamptz
);

-- ---------------------------------------------------------------------
-- Encounter — cada passagem pela unidade (totem ou recepção)
-- ---------------------------------------------------------------------
create table if not exists atendimentos (
  id                   uuid primary key default gen_random_uuid(),
  protocolo            text not null unique,
  "pacienteId"         uuid not null references pacientes(id) on delete cascade,
  dia                  date not null,
  senha                text not null,
  prefixo              text not null,
  origem               text not null default 'totem' check (origem in ('totem','recepcao','simulacao','historico')),
  "totemId"            text,
  "chegadaEm"          timestamptz not null default now(),
  status               text not null default 'aguardando_triagem'
                       check (status in ('aguardando_triagem','aguardando_medico','chamado','em_atendimento','finalizado','nao_compareceu','cancelado')),
  idade                int not null,
  "corSugerida"        text check ("corSugerida" in ('vermelho','laranja','amarelo','verde','azul')),
  "corFinal"           text check ("corFinal" in ('vermelho','laranja','amarelo','verde','azul')),
  "corMotivos"         jsonb not null default '[]'::jsonb,
  "corConfirmadaPor"   text,
  "corConfirmadaEm"    timestamptz,
  "corJustificativa"   text,
  selos                jsonb not null default '[]'::jsonb,
  "nivelPreferencia"   text not null default 'D' check ("nivelPreferencia" in ('A','B','C','D')),
  acompanhante         boolean not null default false,
  questionario         jsonb not null default '{}'::jsonb,   -- QuestionnaireResponse
  alarme               boolean not null default false,
  interrompido         boolean not null default false,
  consentimento        boolean not null default false,
  "identidadeConfirmada" boolean not null default false,
  "previsaoMin"        int,
  consultorio          text,
  chamadas             int not null default 0,
  "chamadoEm"          timestamptz,
  "ultimaChamadaEm"    timestamptz,
  "inicioEm"           timestamptz,
  "fimEm"              timestamptz,
  "medicoId"           uuid references usuarios(id),
  "medicoNome"         text,
  consulta             jsonb,                                  -- SOAP, CID-10, conduta...
  "envioStatus"        text not null default 'local' check ("envioStatus" in ('enviado','pendente','local')),
  "envioTentativas"    int not null default 0,
  "enviadoEm"          timestamptz,
  "atualizadoEm"       timestamptz not null default now()
);
create index if not exists atendimentos_dia_status_idx on atendimentos (dia, status);
create index if not exists atendimentos_paciente_idx   on atendimentos ("pacienteId", "chegadaEm");

-- ---------------------------------------------------------------------
-- Observation — sinais vitais (LOINC), ECG, autorregistros
-- ---------------------------------------------------------------------
create table if not exists observacoes (
  id               uuid primary key default gen_random_uuid(),
  "atendimentoId"  uuid references atendimentos(id) on delete cascade,
  "pacienteId"     uuid not null references pacientes(id) on delete cascade,
  parametro        text not null,           -- pa, temperatura, spo2, fr, fc, ecg, altura, peso, imc, glicemia
  codigo           text,                    -- LOINC
  valor            double precision,
  valor2           double precision,        -- diastólica, quando PA
  "valorTexto"     text,
  unidade          text,
  status           text,                    -- normal | atencao | alerta
  origem           text not null default 'totem' check (origem in ('totem','enfermagem','paciente','historico')),
  dados            jsonb,                   -- amostras do ECG, ritmo etc.
  "registradoPor"  text,
  "registradoEm"   timestamptz not null default now()
);
create index if not exists observacoes_paciente_idx    on observacoes ("pacienteId", parametro, "registradoEm");
create index if not exists observacoes_atendimento_idx on observacoes ("atendimentoId");

-- ---------------------------------------------------------------------
-- Consentimentos (histórico preservado; revogar só preenche "revogadoEm")
-- ---------------------------------------------------------------------
create table if not exists consentimentos (
  id               uuid primary key default gen_random_uuid(),
  "pacienteId"     uuid not null references pacientes(id) on delete cascade,
  "atendimentoId"  uuid references atendimentos(id) on delete set null,
  finalidade       text not null,     -- triagem_unidade | prontuario_nacional | epidemiologia
  versao           text not null,
  aceito           boolean not null,
  origem           text,
  "registradoEm"   timestamptz not null default now(),
  "revogadoEm"     timestamptz
);
create index if not exists consentimentos_paciente_idx on consentimentos ("pacienteId");

-- ---------------------------------------------------------------------
-- AuditEvent — append-only
-- ---------------------------------------------------------------------
create table if not exists auditoria (
  id               uuid primary key default gen_random_uuid(),
  "criadoEm"       timestamptz not null default now(),
  "usuarioId"      uuid,
  "usuarioNome"    text,
  perfil           text,
  acao             text not null,
  "pacienteId"     uuid,
  "atendimentoId"  uuid,
  unidade          text,
  detalhe          jsonb not null default '{}'::jsonb
);
create index if not exists auditoria_criado_idx   on auditoria ("criadoEm" desc);
create index if not exists auditoria_paciente_idx on auditoria ("pacienteId", "criadoEm" desc);

-- ---------------------------------------------------------------------
-- Alertas para a recepção ("Preciso de ajuda" no totem)
-- ---------------------------------------------------------------------
create table if not exists alertas (
  id               uuid primary key default gen_random_uuid(),
  tipo             text not null default 'ajuda',
  "totemId"        text,
  mensagem         text not null,
  "criadoEm"       timestamptz not null default now(),
  "resolvidoEm"    timestamptz,
  "resolvidoPor"   text
);

-- ---------------------------------------------------------------------
-- Contador de senhas do dia, por prefixo (E, P, R, D, N)
-- ---------------------------------------------------------------------
create table if not exists contadores_senha (
  dia      date not null,
  prefixo  text not null,
  ultimo   int  not null default 0,
  primary key (dia, prefixo)
);

-- ---------------------------------------------------------------------
-- Pedidos gerados pela prescrição médica (v6)
--   tipo administracao → fila da sala de medicação (enfermagem administra)
--   tipo farmacia      → fila da farmácia (retirada para uso em casa)
-- ---------------------------------------------------------------------
create table if not exists pedidos (
  id                  uuid primary key default gen_random_uuid(),
  "atendimentoId"     uuid not null references atendimentos(id) on delete cascade,
  "pacienteId"        uuid not null references pacientes(id) on delete cascade,
  dia                 date not null,
  tipo                text not null check (tipo in ('administracao','farmacia')),
  status              text not null default 'aguardando'
                      check (status in ('aguardando_etapa','aguardando','chamado','em_andamento','concluido','nao_compareceu','cancelado')),
  itens               jsonb not null default '[]'::jsonb,
  senha               text not null,
  "corRisco"          text,
  "nivelPreferencia"  text not null default 'D',
  "prescritorNome"    text,
  local               text,
  chamadas            int not null default 0,
  "chamadoEm"         timestamptz,
  "ultimaChamadaEm"   timestamptz,
  "inicioEm"          timestamptz,
  "concluidoEm"       timestamptz,
  "responsavelId"     uuid references usuarios(id),
  "responsavelNome"   text,
  observacao          text,
  "criadoEm"          timestamptz not null default now(),
  "atualizadoEm"      timestamptz not null default now()
);
create index if not exists pedidos_dia_tipo_idx    on pedidos (dia, tipo, status);
create index if not exists pedidos_atendimento_idx on pedidos ("atendimentoId");
create index if not exists pedidos_paciente_idx    on pedidos ("pacienteId", "criadoEm" desc);

-- Perfil da farmácia (v6): recria a regra de perfis aceitos
alter table usuarios drop constraint if exists usuarios_perfil_check;
alter table usuarios add constraint usuarios_perfil_check
  check (perfil in ('recepcao','enfermagem','medico','gestor','admin','farmacia'));

-- ---------------------------------------------------------------------
-- RLS ligado, sem políticas: nada exposto pela chave pública
-- ---------------------------------------------------------------------
alter table pacientes        enable row level security;
alter table usuarios         enable row level security;
alter table sessoes          enable row level security;
alter table config           enable row level security;
alter table totens           enable row level security;
alter table atendimentos     enable row level security;
alter table observacoes      enable row level security;
alter table consentimentos   enable row level security;
alter table auditoria        enable row level security;
alter table alertas          enable row level security;
alter table contadores_senha enable row level security;
alter table pedidos          enable row level security;

-- =====================================================================
-- SEED — dados fictícios
-- Senha de todos os cidadãos: teste123   ·   Senha da equipe: demo123
-- =====================================================================
insert into config (chave, valor) values ('geral', '{}'::jsonb)
on conflict (chave) do nothing;

insert into totens (id, nome, unidade) values
  ('TOT-UBS01-01', 'Totem 01 — Entrada principal', 'UBS Modelo — Ambiente de Demonstração'),
  ('TOT-UBS01-02', 'Totem 02 — Recepção',          'UBS Modelo — Ambiente de Demonstração'),
  ('TOT-UBS01-03', 'Totem 03 — Corredor B',        'UBS Modelo — Ambiente de Demonstração')
on conflict (id) do nothing;

insert into usuarios (login, nome, perfil, "senhaHash", consultorio) values
  ('recepcao',   'Rita Moraes (Recepção)',        'recepcao',   'd3ad9315b7be5dd53b31a273b3b3aba5defe700808305aa16a3062b76658a791', null),
  ('enfermagem', 'Enf. Sônia Paiva',              'enfermagem', 'd3ad9315b7be5dd53b31a273b3b3aba5defe700808305aa16a3062b76658a791', null),
  ('medico1',    'Dra. Camila Torres',            'medico',     'd3ad9315b7be5dd53b31a273b3b3aba5defe700808305aa16a3062b76658a791', '1'),
  ('medico2',    'Dr. André Lins',                'medico',     'd3ad9315b7be5dd53b31a273b3b3aba5defe700808305aa16a3062b76658a791', '2'),
  ('gestor',     'Vera Matos (Gestora)',          'gestor',     'd3ad9315b7be5dd53b31a273b3b3aba5defe700808305aa16a3062b76658a791', null),
  ('admin',      'Administrador do Simulador',    'admin',      'd3ad9315b7be5dd53b31a273b3b3aba5defe700808305aa16a3062b76658a791', null)
on conflict (login) do nothing;

-- v6: farmacêutico de teste (senha demo123)
insert into usuarios (login, nome, perfil, "senhaHash", consultorio) values
  ('farmacia',   'Farm. Júlio Prado',             'farmacia',   'd3ad9315b7be5dd53b31a273b3b3aba5defe700808305aa16a3062b76658a791', null)
on conflict (login) do nothing;

insert into pacientes (cpf, "dataNascimento", "nomeCivil", "nomeSocial", sexo, cns, municipio, telefone, confiabilidade, "senhaHash", "perfilDemo") values
  ('99900000188', '1942-03-14', 'Antônia Ferreira Lima', null, 'F', '710433218196009', 'Cidade Modelo/SP', '(11) 9****-1201', 'confiavel',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"84 anos, hipertensa — Prioridade especial 80+","cenario":"hipertenso_leve","motivo":"consulta_rotina","sintomas":["tontura"],"duracao":"4_7_dias","dor":2,"preexistentes":["hipertensao"],"medicamentos":["losartana"],"alergias":["nenhuma"],"alarmes":{},"prefs":{"acompanhante":true},"altura":1.56,"peso":61}'),
  ('99900000269', '1963-05-20', 'Carlos Eduardo Nunes', null, 'M', '713389083863798', 'Cidade Modelo/SP', '(11) 9****-1202', 'verificado',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"63 anos, diabético, febre 38,9 °C — 60+, amarelo","cenario":"febril","motivo":"sintomas_novos","sintomas":["febre","tosse","dor_cabeca"],"duracao":"1_3_dias","dor":4,"preexistentes":["diabetes"],"medicamentos":["metformina"],"alergias":["nenhuma"],"alarmes":{},"prefs":{},"altura":1.72,"peso":84}'),
  ('99900000340', '1997-08-02', 'Juliana Martins Rocha', null, 'F', '740265423511617', 'Cidade Modelo/SP', '(11) 9****-1203', 'verificado',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"29 anos, gestante de 32 semanas","cenario":"gestante","motivo":"consulta_rotina","sintomas":["dor_cabeca"],"duracao":"horas","dor":3,"preexistentes":["nenhuma"],"medicamentos":["outro"],"alergias":["nenhuma"],"alarmes":{},"prefs":{"gestante":true},"altura":1.64,"peso":74}'),
  ('99900000420', '1985-01-11', 'Marcos Vinícius Souza', null, 'M', '755940781618499', 'Cidade Modelo/SP', '(11) 9****-1204', 'basico',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"41 anos, IMC 36 — Obeso (automático)","cenario":"obesidade","motivo":"renovacao_receita","sintomas":[],"duracao":"mais_7_dias","dor":0,"preexistentes":["hipertensao"],"medicamentos":["losartana"],"alergias":["nenhuma"],"alarmes":{},"prefs":{},"altura":1.75,"peso":110}'),
  ('99900000501', '1991-06-30', 'Pedro Henrique Alves', null, 'M', '759310341316476', 'Cidade Modelo/SP', '(11) 9****-1205', 'verificado',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"35 anos, dor no peito + taquicardia — Laranja","cenario":"taquicardia","motivo":"sintomas_novos","sintomas":["dor_peito","tontura"],"duracao":"horas","dor":7,"preexistentes":["nenhuma"],"medicamentos":["nenhum"],"alergias":["nenhuma"],"alarmes":{"dorPeitoAgora":true},"prefs":{},"altura":1.80,"peso":79}'),
  ('99900000692', '1974-02-17', 'Lúcia Helena Barros', null, 'F', '752553419283272', 'Cidade Modelo/SP', '(11) 9****-1206', 'confiavel',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"52 anos, cadeirante — Pessoa com deficiência","cenario":"normal","motivo":"retorno","sintomas":["dor_abdominal"],"duracao":"4_7_dias","dor":4,"preexistentes":["nenhuma"],"medicamentos":["omeprazol"],"alergias":["dipirona"],"alarmes":{},"prefs":{"deficiencia":"fisica"},"altura":1.60,"peso":58}'),
  ('99900000773', '2007-04-09', 'Rafael Costa Pinto', null, 'M', '795376724238844', 'Cidade Modelo/SP', '(11) 9****-1207', 'basico',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"19 anos, TEA","cenario":"normal","motivo":"sintomas_novos","sintomas":["dor_cabeca"],"duracao":"1_3_dias","dor":5,"preexistentes":["nenhuma"],"medicamentos":["nenhum"],"alergias":["nenhuma"],"alarmes":{},"prefs":{"tea":true,"acompanhante":true},"altura":1.77,"peso":66}'),
  ('99900000854', '1993-09-25', 'Fernanda Oliveira Dias', null, 'F', '796965328710127', 'Cidade Modelo/SP', '(11) 9****-1208', 'verificado',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"33 anos, com bebê de 8 meses — Criança de colo","cenario":"normal","motivo":"sintomas_novos","sintomas":["tosse","dor_cabeca"],"duracao":"1_3_dias","dor":3,"preexistentes":["nenhuma"],"medicamentos":["nenhum"],"alergias":["nenhuma"],"alarmes":{},"prefs":{"criancaColoIdade":0},"altura":1.63,"peso":62}'),
  ('99900000935', '1999-03-03', 'Bruno Teixeira Gomes', null, 'M', '726916697848014', 'Cidade Modelo/SP', '(11) 9****-1209', 'basico',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"27 anos, doou sangue há 40 dias — Doador","cenario":"normal","motivo":"sintomas_novos","sintomas":["diarreia"],"duracao":"1_3_dias","dor":3,"preexistentes":["nenhuma"],"medicamentos":["nenhum"],"alergias":["nenhuma"],"alarmes":{},"prefs":{"doadorDias":40},"altura":1.82,"peso":80}'),
  ('99900001079', '1981-07-12', 'Paula Regina Campos', null, 'F', '714893252880951', 'Cidade Modelo/SP', '(11) 9****-1210', 'verificado',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"45 anos, lactante","cenario":"normal","motivo":"consulta_rotina","sintomas":[],"duracao":"mais_7_dias","dor":1,"preexistentes":["nenhuma"],"medicamentos":["nenhum"],"alergias":["penicilina"],"alarmes":{},"prefs":{"lactante":true},"altura":1.66,"peso":68}'),
  ('99900001150', '1988-10-05', 'João Batista Moreira', null, 'M', '770154303911717', 'Cidade Modelo/SP', '(11) 9****-1211', 'basico',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"38 anos, muleta pós-fratura — Mobilidade reduzida","cenario":"normal","motivo":"curativo","sintomas":[],"duracao":"mais_7_dias","dor":4,"preexistentes":["nenhuma"],"medicamentos":["outro"],"alergias":["nenhuma"],"alarmes":{},"prefs":{"mobilidade":true},"altura":1.74,"peso":77}'),
  ('99900001230', '1996-12-01', 'Gabriel Santos Ribeiro', null, 'M', '782278248963834', 'Cidade Modelo/SP', '(11) 9****-1212', 'basico',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"30 anos, sem prioridade — tosse (verde)","cenario":"normal","motivo":"sintomas_novos","sintomas":["tosse"],"duracao":"4_7_dias","dor":1,"preexistentes":["nenhuma"],"medicamentos":["nenhum"],"alergias":["nenhuma"],"alarmes":{},"prefs":{},"altura":1.79,"peso":75}'),
  ('99900001311', '2002-05-15', 'Mariana Lopes Freitas', null, 'F', '746578713315097', 'Cidade Modelo/SP', '(11) 9****-1213', 'verificado',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"24 anos, sem prioridade — renovação de receita (azul)","cenario":"normal","motivo":"renovacao_receita","sintomas":[],"duracao":"mais_7_dias","dor":0,"preexistentes":["asma_dpoc"],"medicamentos":["outro"],"alergias":["nenhuma"],"alarmes":{},"prefs":{},"altura":1.62,"peso":55}'),
  ('99900001400', '1979-11-20', 'Ricardo Almeida Cruz', null, 'M', '783930103105181', 'Cidade Modelo/SP', '(11) 9****-1214', 'basico',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"47 anos, sem prioridade — dor abdominal forte (amarelo)","cenario":"normal","motivo":"sintomas_novos","sintomas":["dor_abdominal","vomito"],"duracao":"horas","dor":8,"preexistentes":["nenhuma"],"medicamentos":["nenhum"],"alergias":["nenhuma"],"alarmes":{},"prefs":{},"altura":1.70,"peso":82}'),
  ('99900001583', '1990-04-22', 'Roberto Silva Andrade', 'Alice Andrade', 'F', '734738299737632', 'Cidade Modelo/SP', '(11) 9****-1215', 'confiavel',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"36 anos, nome social Alice — sem prioridade (verde)","cenario":"normal","motivo":"sintomas_novos","sintomas":["manchas_pele"],"duracao":"4_7_dias","dor":2,"preexistentes":["nenhuma"],"medicamentos":["outro"],"alergias":["nenhuma"],"alarmes":{},"prefs":{},"altura":1.69,"peso":63}'),
  ('99900001664', '1955-08-08', 'Sebastião Rodrigues Melo', null, 'M', '711656670106518', 'Cidade Modelo/SP', '(11) 9****-1216', 'verificado',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"71 anos, hipertenso — 60+","cenario":"hipertenso","motivo":"retorno","sintomas":["dor_cabeca","tontura"],"duracao":"1_3_dias","dor":5,"preexistentes":["hipertensao","cardiopatia"],"medicamentos":["losartana","aas"],"alergias":["nenhuma"],"alarmes":{},"prefs":{},"altura":1.68,"peso":79}'),
  ('99900001745', '1959-01-30', 'Helena Duarte Prado', null, 'F', '733387262473172', 'Cidade Modelo/SP', '(11) 9****-1217', 'basico',
   '289160db0d9f39f9ae1754c4ec9c16f90b50e32e09c5fb5481ae642b3d3d1a36',
   '{"resumo":"67 anos, asma, SpO₂ 93 % — 60+, amarelo","cenario":"saturacao_limite","motivo":"sintomas_novos","sintomas":["tosse","falta_ar"],"duracao":"1_3_dias","dor":2,"preexistentes":["asma_dpoc"],"medicamentos":["outro"],"alergias":["aines"],"alarmes":{},"prefs":{},"altura":1.58,"peso":64}')
on conflict (cpf) do nothing;
