// =====================================================================
// api-index.ts — Backend do Simulador de Totem de Triagem (Supabase Edge Function / Deno)
// NOVALE · AMBIENTE DE SIMULAÇÃO — DADOS FICTÍCIOS
//
// • Uma URL só. O corpo diz a ação: { acao: "fila_listar", dados: {...}, sessao: "token" }
// • Resposta: { ok: true, dados } ou { ok: false, erro }
// • Roteador central: ACOES (tudo que existe) + PUBLICAS + CIDADAO + EQUIPE (por perfil) + ADMIN.
//   Ação nova que não entrar no roteador dá "ação desconhecida".
//   Ação que estiver em ACOES mas não estiver classificada em nenhuma lista trava o
//   backend com mensagem explícita (verificarRoteador) — para ninguém esquecer.
// • Toda regra de negócio fica aqui: medição simulada, classificação de risco,
//   selos de preferência legal, ordenação da fila, senhas, auditoria, FHIR.
// • Banco: conexão direta pelo SUPABASE_DB_URL (variável que o Supabase já fornece
//   às Edge Functions). Colunas camelCase SEMPRE entre aspas no SQL.
// • Publicar:  supabase functions deploy api --no-verify-jwt
//   (a função tem sessão própria; o --no-verify-jwt evita erro com chaves publishable)
// =====================================================================
// deno-lint-ignore-file no-explicit-any
import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL") ?? "", {
  prepare: false,
  max: 4,
  idle_timeout: 20,
  connect_timeout: 10,
});

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

class ErroApi extends Error {
  status: number;
  constructor(msg: string, status = 400) {
    super(msg);
    this.status = status;
  }
}

// =====================================================================
// CONFIGURAÇÃO (padrões; o que estiver salvo na tabela config sobrescreve)
// Todo limiar clínico é PARÂMETRO DE DEMONSTRAÇÃO, NÃO VALIDADO CLINICAMENTE.
// =====================================================================
const CONFIG_PADRAO = {
  unidade: "UBS Modelo — Ambiente de Demonstração",
  fuso: "America/Sao_Paulo",
  criterios: {
    idoso80: true, idoso60: true, pcd: true, tea: true, gestante: true, lactante: true,
    criancaColo: true, obeso: true, mobilidade: true, doador: true,
  },
  imcCorte: 30,                 // 30 | 35 | 40
  criancaColoIdadeMax: 2,       // anos
  doadorValidadeDias: 120,
  intercalar: { ativo: false, preferenciais: 2, gerais: 1 },
  esperaMaxMin: { vermelho: 0, laranja: 10, amarelo: 60, verde: 120, azul: 240 }, // 0 = sem limite
  limiares: {
    pas: { atencaoAlto: 140, atencaoBaixo: 100, alertaAlto: 180, alertaBaixo: 90 },
    pad: { atencaoAlto: 90, alertaAlto: 110 },
    fc: { atencaoAlto: 100, atencaoBaixo: 60, alertaAlto: 120, alertaBaixo: 50 },
    fr: { atencaoAlto: 20, alertaAlto: 24, alertaBaixo: 10 },
    temperatura: { atencaoAlto: 37.8, alertaAlto: 39, alertaBaixo: 35 },
    spo2: { atencaoAte: 94, alertaAbaixo: 92 },
    dorIntensa: 8,
    febreIdade: 60,
  },
  exigirTriagemEnfermagem: true, // vermelho/laranja podem ser chamados mesmo sem confirmação
  minutosPorAtendimento: 12,
  consultoriosAtivos: 2,
  falhaEnvioPct: 10,             // % de falha simulada no envio ao prontuário nacional
  painelExibicao: "senha",       // "senha" | "primeiroNome"
  inatividadeSeg: 60,
  afericaoSeg: { min: 2, max: 4 },   // duração simulada de cada medição (s)
  versaoTermo: "2026.12-SIM",
  localMedicacao: "Sala de medicação",
  localFarmacia: "Farmácia — guichê 1",
};
type Config = typeof CONFIG_PADRAO;

function mesclar(base: any, extra: any): any {
  if (Array.isArray(base) || typeof base !== "object" || base === null) return extra ?? base;
  const out: any = { ...base };
  for (const k of Object.keys(extra ?? {})) {
    out[k] = (k in base && typeof base[k] === "object" && !Array.isArray(base[k]) && base[k] !== null)
      ? mesclar(base[k], extra[k])
      : extra[k];
  }
  return out;
}

async function lerConfig(): Promise<Config> {
  const r = await sql`select valor from config where chave = 'geral'`;
  return mesclar(CONFIG_PADRAO, r[0]?.valor ?? {});
}

// =====================================================================
// CATÁLOGOS (códigos; os textos ficam no dicionário do index.html)
// =====================================================================
const CATALOGOS = {
  motivos: ["sintomas_novos", "consulta_rotina", "retorno", "renovacao_receita", "exames", "vacina", "curativo", "outro"],
  motivosRotina: ["renovacao_receita", "exames", "vacina", "curativo", "retorno", "consulta_rotina"],
  sintomas: ["febre", "tosse", "falta_ar", "dor_peito", "dor_cabeca", "tontura", "vomito", "diarreia",
    "dor_abdominal", "sangramento", "desmaio", "manchas_pele", "dor_garganta", "dor_corpo"],
  duracoes: ["horas", "1_3_dias", "4_7_dias", "mais_7_dias"],
  preexistentes: ["hipertensao", "diabetes", "cardiopatia", "asma_dpoc", "doenca_renal", "cancer", "imunossupressao", "nenhuma", "outra"],
  medicamentos: ["losartana", "metformina", "insulina", "aas", "sinvastatina", "omeprazol", "levotiroxina", "anticoncepcional", "nenhum", "outro"],
  alergias: ["dipirona", "penicilina", "aines", "iodo", "latex", "nenhuma", "outra"],
  alarmes: ["dorPeitoAgora", "faltaArIntensa", "sinaisNeurologicos", "sangramentoIntenso", "desmaioHoje"],
  deficiencias: ["fisica", "visual", "auditiva", "intelectual", "multipla"],
  cenarios: ["normal", "hipertenso", "hipertenso_leve", "febril", "hipoxia", "saturacao_limite", "taquicardia",
    "bradicardia", "arritmia", "obesidade", "idoso_fragil", "gestante", "aleatorio"],
  cid10: <[string, string][]>[
    ["I10", "Hipertensão essencial (primária)"], ["E11.9", "Diabetes mellitus tipo 2 sem complicações"],
    ["J06.9", "Infecção aguda das vias aéreas superiores, não especificada"], ["J45.9", "Asma não especificada"],
    ["R50.9", "Febre não especificada"], ["R07.4", "Dor torácica, não especificada"], ["R51", "Cefaleia"],
    ["R10.4", "Outras dores abdominais e as não especificadas"], ["A09", "Diarreia e gastroenterite de origem infecciosa presumível"],
    ["I48", "Flutter e fibrilação atrial"], ["E66.9", "Obesidade não especificada"], ["Z34.9", "Supervisão de gravidez normal"],
    ["Z76.0", "Emissão de prescrição de repetição"], ["S82.9", "Fratura da perna, parte não especificada"],
    ["L30.9", "Dermatite não especificada"], ["R42", "Tontura e instabilidade"], ["F84.0", "Autismo infantil"],
    ["Z00.0", "Exame médico geral"],
  ],
  vias: ["VO", "IV", "IM", "SC", "Inalatória", "Tópica", "SL"],
  // Lista curta de exemplo (simulada). destino: onde o paciente recebe o medicamento.
  medicamentosPrescricao: [
    { nome: "Dipirona 1 g/2 mL — ampola", via: "IV", posologia: "1 ampola agora, diluída", destino: "unidade" },
    { nome: "Cetoprofeno 100 mg — ampola", via: "IM", posologia: "1 ampola agora", destino: "unidade" },
    { nome: "Ondansetrona 4 mg — ampola", via: "IV", posologia: "1 ampola agora", destino: "unidade" },
    { nome: "Soro fisiológico 0,9% 500 mL", via: "IV", posologia: "Correr em 1 hora", destino: "unidade" },
    { nome: "Salbutamol — nebulização", via: "Inalatória", posologia: "10 gotas em 3 mL de SF, agora", destino: "unidade" },
    { nome: "Dexametasona 4 mg — ampola", via: "IM", posologia: "1 ampola agora", destino: "unidade" },
    { nome: "Insulina regular", via: "SC", posologia: "Conforme glicemia capilar", destino: "unidade" },
    { nome: "Paracetamol 750 mg — comprimido", via: "VO", posologia: "1 cp de 6/6 h se dor ou febre", destino: "farmacia", quantidade: "20 comprimidos" },
    { nome: "Dipirona 500 mg — comprimido", via: "VO", posologia: "1 cp de 6/6 h se dor ou febre", destino: "farmacia", quantidade: "20 comprimidos" },
    { nome: "Amoxicilina 500 mg — cápsula", via: "VO", posologia: "1 cáps de 8/8 h por 7 dias", destino: "farmacia", quantidade: "21 cápsulas" },
    { nome: "Ibuprofeno 600 mg — comprimido", via: "VO", posologia: "1 cp de 8/8 h por 3 dias", destino: "farmacia", quantidade: "9 comprimidos" },
    { nome: "Losartana 50 mg — comprimido", via: "VO", posologia: "1 cp ao dia", destino: "farmacia", quantidade: "30 comprimidos" },
    { nome: "Metformina 850 mg — comprimido", via: "VO", posologia: "1 cp 2x ao dia", destino: "farmacia", quantidade: "60 comprimidos" },
    { nome: "Omeprazol 20 mg — cápsula", via: "VO", posologia: "1 cáps em jejum", destino: "farmacia", quantidade: "30 cápsulas" },
    { nome: "Prednisolona 20 mg — comprimido", via: "VO", posologia: "1 cp ao dia por 5 dias", destino: "farmacia", quantidade: "5 comprimidos" },
    { nome: "Sais de reidratação oral", via: "VO", posologia: "Após cada evacuação", destino: "farmacia", quantidade: "4 envelopes" },
  ],
  parametros: [
    { codigo: "pa", loinc: "85354-9", unidade: "mmHg", faixa: "< 140/90 mmHg" },
    { codigo: "temperatura", loinc: "8310-5", unidade: "°C", faixa: "35,0 – 37,7 °C" },
    { codigo: "spo2", loinc: "59408-5", unidade: "%", faixa: "≥ 95 %" },
    { codigo: "fr", loinc: "9279-1", unidade: "irpm", faixa: "12 – 20 irpm" },
    { codigo: "fc", loinc: "8867-4", unidade: "bpm", faixa: "60 – 100 bpm" },
    { codigo: "ecg", loinc: "11524-6", unidade: "", faixa: "Ritmo sinusal 60 – 100 bpm" },
    { codigo: "altura", loinc: "8302-2", unidade: "m", faixa: "—" },
    { codigo: "peso", loinc: "29463-7", unidade: "kg", faixa: "—" },
    { codigo: "imc", loinc: "39156-5", unidade: "kg/m²", faixa: "18,5 – 24,9 kg/m²" },
  ],
};
const LOINC: Record<string, string> = Object.fromEntries(CATALOGOS.parametros.map((p) => [p.codigo, p.loinc]));
LOINC.pas = "8480-6";
LOINC.pad = "8462-4";
LOINC.glicemia = "2339-0";
const UNIDADE: Record<string, string> = Object.fromEntries(CATALOGOS.parametros.map((p) => [p.codigo, p.unidade]));
UNIDADE.glicemia = "mg/dL";
const FAIXA: Record<string, string> = Object.fromEntries(CATALOGOS.parametros.map((p) => [p.codigo, p.faixa]));
FAIXA.glicemia = "70 – 99 mg/dL (jejum)";

const CORES = ["vermelho", "laranja", "amarelo", "verde", "azul"] as const;
const RANK_COR: Record<string, number> = { vermelho: 0, laranja: 1, amarelo: 2, verde: 3, azul: 4 };
const NOME_COR: Record<string, string> = { vermelho: "Vermelho", laranja: "Laranja", amarelo: "Amarelo", verde: "Verde", azul: "Azul" };
const STATUS_ESPERA = ["aguardando_triagem", "aguardando_medico"];
const STATUS_ABERTO = ["aguardando_triagem", "aguardando_medico", "chamado", "em_atendimento"];

// =====================================================================
// UTILITÁRIOS
// =====================================================================
function hojeEm(fuso: string, d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: fuso, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
function horaEm(fuso: string, d: Date | string): string {
  return new Intl.DateTimeFormat("pt-BR", { timeZone: fuso, hour: "2-digit", minute: "2-digit" }).format(new Date(d));
}
function idadeEm(nasc: string, ref: string): number {
  const [ay, am, ad] = nasc.split("-").map(Number);
  const [ry, rm, rd] = ref.split("-").map(Number);
  let i = ry - ay;
  if (rm < am || (rm === am && rd < ad)) i--;
  return i;
}
function isoData(v: any): string | null {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}
function soDigitos(s: any): string {
  return String(s ?? "").replace(/\D/g, "");
}
function formatarCpf(c: string): string {
  return c.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, "$1.$2.$3-$4");
}
function arred(n: number, casas = 1): number {
  const f = 10 ** casas;
  return Math.round(n * f) / f;
}
function aleat(min: number, max: number): number {
  return min + Math.random() * (max - min);
}
function escolher<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}
function tokenNovo(): string {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
async function sha256(txt: string): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(txt));
  return Array.from(new Uint8Array(h), (x) => x.toString(16).padStart(2, "0")).join("");
}
function protocoloNovo(dia: string): string {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const b = new Uint8Array(6);
  crypto.getRandomValues(b);
  return dia.replace(/-/g, "") + "-" + Array.from(b, (x) => abc[x % abc.length]).join("");
}
function exigir(cond: any, msg: string, status = 400): asserts cond {
  if (!cond) throw new ErroApi(msg, status);
}

// =====================================================================
// PACIENTES
// =====================================================================
const COLS_PACIENTE = sql`id, cpf, "dataNascimento"::text as "dataNascimento", "nomeCivil", "nomeSocial", sexo, cns,
  municipio, telefone, confiabilidade, "perfilDemo"`;

function pacientePublico(p: any, dia: string) {
  return {
    id: p.id,
    cpf: formatarCpf(p.cpf),
    teste: true,
    dataNascimento: p.dataNascimento,
    nomeCivil: p.nomeCivil,
    nomeSocial: p.nomeSocial,
    nomeExibicao: p.nomeSocial || p.nomeCivil,
    sexo: p.sexo,
    cns: p.cns,
    municipio: p.municipio,
    telefone: p.telefone,
    confiabilidade: p.confiabilidade,
    idade: idadeEm(p.dataNascimento, dia),
  };
}

// Quais perguntas de preferência legal fazem sentido para o perfil
function perguntasAplicaveis(sexo: string, idade: number): string[] {
  const q: string[] = [];
  if (sexo === "F" && idade >= 10 && idade <= 55) q.push("gestante", "lactante");
  if (idade >= 14) q.push("criancaColo");
  q.push("deficiencia", "tea", "mobilidade");
  if (idade >= 16) q.push("doador");
  q.push("acompanhante");
  return q;
}

// =====================================================================
// MEDIÇÃO SIMULADA (gerador de valores por cenário + status por limiar)
// =====================================================================
const CENARIOS: Record<string, any> = {
  normal: { pas: 118, pad: 76, fc: 74, fr: 16, temperatura: 36.5, spo2: 98, ritmo: "sinusal" },
  hipertenso: { pas: 168, pad: 102, fc: 84, fr: 17, temperatura: 36.6, spo2: 97, ritmo: "sinusal" },
  hipertenso_leve: { pas: 146, pad: 86, fc: 78, fr: 16, temperatura: 36.4, spo2: 96, ritmo: "sinusal" },
  febril: { pas: 124, pad: 80, fc: 104, fr: 20, temperatura: 38.9, spo2: 96, ritmo: "sinusal" },
  hipoxia: { pas: 128, pad: 82, fc: 108, fr: 26, temperatura: 37.2, spo2: 89, ritmo: "sinusal" },
  saturacao_limite: { pas: 130, pad: 82, fc: 92, fr: 20, temperatura: 36.9, spo2: 93, ritmo: "sinusal" },
  taquicardia: { pas: 132, pad: 84, fc: 128, fr: 20, temperatura: 36.8, spo2: 97, ritmo: "taquicardia" },
  bradicardia: { pas: 116, pad: 72, fc: 46, fr: 14, temperatura: 36.3, spo2: 97, ritmo: "bradicardia" },
  arritmia: { pas: 136, pad: 86, fc: 112, fr: 18, temperatura: 36.6, spo2: 96, ritmo: "fa" },
  obesidade: { pas: 136, pad: 86, fc: 82, fr: 17, temperatura: 36.6, spo2: 97, ritmo: "sinusal", peso: 110, altura: 1.75 },
  idoso_fragil: { pas: 102, pad: 64, fc: 58, fr: 18, temperatura: 35.8, spo2: 94, ritmo: "sinusal", peso: 52, altura: 1.55 },
  gestante: { pas: 112, pad: 72, fc: 88, fr: 18, temperatura: 36.7, spo2: 98, ritmo: "sinusal" },
};

function valoresCenario(cenario: string): any {
  if (cenario === "aleatorio" || !CENARIOS[cenario]) {
    return {
      pas: Math.round(aleat(95, 185)), pad: Math.round(aleat(58, 112)), fc: Math.round(aleat(48, 130)),
      fr: Math.round(aleat(12, 27)), temperatura: arred(aleat(35.6, 39.4)), spo2: Math.round(aleat(88, 99)),
      ritmo: escolher(["sinusal", "sinusal", "sinusal", "fa"]),
    };
  }
  return CENARIOS[cenario];
}

function statusPorLimiar(par: string, v: number, v2: number | null, cfg: Config): "normal" | "atencao" | "alerta" {
  const L = cfg.limiares;
  const pior = (a: string, b: string) => (["normal", "atencao", "alerta"].indexOf(a) > ["normal", "atencao", "alerta"].indexOf(b) ? a : b) as any;
  switch (par) {
    case "pa": {
      let s1 = "normal", s2 = "normal";
      if (v >= L.pas.alertaAlto || v < L.pas.alertaBaixo) s1 = "alerta";
      else if (v >= L.pas.atencaoAlto || v < L.pas.atencaoBaixo) s1 = "atencao";
      if (v2 != null) {
        if (v2 >= L.pad.alertaAlto) s2 = "alerta";
        else if (v2 >= L.pad.atencaoAlto) s2 = "atencao";
      }
      return pior(s1, s2);
    }
    case "fc":
      if (v > L.fc.alertaAlto || v < L.fc.alertaBaixo) return "alerta";
      if (v > L.fc.atencaoAlto || v < L.fc.atencaoBaixo) return "atencao";
      return "normal";
    case "fr":
      if (v > L.fr.alertaAlto || v < L.fr.alertaBaixo) return "alerta";
      if (v > L.fr.atencaoAlto) return "atencao";
      return "normal";
    case "temperatura":
      if (v >= L.temperatura.alertaAlto || v < L.temperatura.alertaBaixo) return "alerta";
      if (v >= L.temperatura.atencaoAlto) return "atencao";
      return "normal";
    case "spo2":
      if (v < L.spo2.alertaAbaixo) return "alerta";
      if (v <= L.spo2.atencaoAte) return "atencao";
      return "normal";
    case "imc":
      if (v >= 40) return "alerta";
      if (v >= 25 || v < 18.5) return "atencao";
      return "normal";
    case "glicemia":
      if (v >= 250 || v < 60) return "alerta";
      if (v >= 100 || v < 70) return "atencao";
      return "normal";
    default:
      return "normal";
  }
}

function classeImc(imc: number): string {
  if (imc < 18.5) return "baixo_peso";
  if (imc < 25) return "normal";
  if (imc < 30) return "sobrepeso";
  if (imc < 35) return "obesidade1";
  if (imc < 40) return "obesidade2";
  return "obesidade3";
}

// ECG sintético de 10 s, derivação DII, 100 Hz (1000 amostras, em mV)
function gerarEcg(ritmo: string, fc: number): number[] {
  const fs = 100, n = 1000;
  const g = (x: number, s: number) => Math.exp(-(x * x) / (2 * s * s));
  const batidas: { t: number; rr: number }[] = [];
  let t = 0.35;
  while (t < 10.5) {
    let rr = 60 / Math.max(30, fc);
    rr *= ritmo === "fa" ? aleat(0.55, 1.45) : 1 + (Math.random() - 0.5) * 0.05;
    batidas.push({ t, rr });
    t += rr;
  }
  const fase = Math.random() * 6;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const tm = i / fs;
    let v = 0.04 * Math.sin(2 * Math.PI * 0.25 * tm + fase); // linha de base respiratória
    for (const b of batidas) {
      const dt = tm - b.t;
      if (dt < -0.35 || dt > 0.7) continue;
      const qt = 0.22 + 0.12 * Math.sqrt(b.rr);
      if (ritmo !== "fa") v += 0.14 * g(dt + 0.16, 0.022);
      v += -0.12 * g(dt + 0.035, 0.009) + 1.15 * g(dt, 0.011) - 0.28 * g(dt - 0.032, 0.011) + 0.32 * g(dt - qt, 0.045);
    }
    if (ritmo === "fa") v += 0.05 * Math.sin(2 * Math.PI * 6.3 * tm + fase) + 0.03 * Math.sin(2 * Math.PI * 7.9 * tm);
    v += (Math.random() - 0.5) * 0.03;
    out.push(arred(v, 2));
  }
  return out;
}

function interpretarEcg(ritmo: string, fc: number, cfg: Config) {
  if (ritmo === "fa") return { ritmo, texto: "Fibrilação atrial (simulada)", chave: "ecg_fa", status: "alerta" as const };
  if (fc > cfg.limiares.fc.atencaoAlto) return { ritmo: "taquicardia", texto: "Taquicardia sinusal", chave: "ecg_taqui", status: statusPorLimiar("fc", fc, null, cfg) };
  if (fc < cfg.limiares.fc.atencaoBaixo) return { ritmo: "bradicardia", texto: "Bradicardia sinusal", chave: "ecg_bradi", status: statusPorLimiar("fc", fc, null, cfg) };
  return { ritmo: "sinusal", texto: "Ritmo sinusal normal", chave: "ecg_normal", status: "normal" as const };
}

// Gera (ou recebe manualmente) a medição de um parâmetro
function medir(par: string, cenario: string, perfil: any, manual: any, cfg: Config, extra: any = {}) {
  const base = valoresCenario(cenario);
  const temManual = manual !== undefined && manual !== null && manual !== "";
  const j = (v: number, d: number) => v + (Math.random() - 0.5) * 2 * d;
  const m: any = { parametro: par, codigo: LOINC[par], unidade: UNIDADE[par], faixa: FAIXA[par], manual: !!temManual };
  switch (par) {
    case "pa": {
      let s = Math.round(j(base.pas, 4)), d = Math.round(j(base.pad, 3));
      if (temManual) {
        const [a, b] = String(manual).split(/[\/x ]+/).map(Number);
        exigir(a > 40 && a < 300 && b > 20 && b < 200, "Informe a PA como 120/80.");
        s = a; d = b;
      }
      m.valor = s; m.valor2 = d; m.texto = `${s}/${d}`;
      m.status = statusPorLimiar("pa", s, d, cfg);
      break;
    }
    case "temperatura": {
      const v = temManual ? Number(manual) : arred(j(base.temperatura, 0.15));
      exigir(v > 30 && v < 45, "Temperatura inválida.");
      m.valor = v; m.texto = v.toFixed(1).replace(".", ",");
      m.status = statusPorLimiar("temperatura", v, null, cfg);
      break;
    }
    case "spo2": {
      const v = temManual ? Number(manual) : Math.min(100, Math.round(j(base.spo2, 0.6)));
      exigir(v >= 50 && v <= 100, "SpO₂ inválida.");
      m.valor = v; m.texto = String(v);
      m.status = statusPorLimiar("spo2", v, null, cfg);
      break;
    }
    case "fr": {
      const v = temManual ? Number(manual) : Math.round(j(base.fr, 1));
      exigir(v > 4 && v < 60, "FR inválida.");
      m.valor = v; m.texto = String(v);
      m.status = statusPorLimiar("fr", v, null, cfg);
      break;
    }
    case "fc": {
      const v = temManual ? Number(manual) : Math.round(j(base.fc, 3));
      exigir(v > 20 && v < 250, "FC inválida.");
      m.valor = v; m.texto = String(v);
      m.status = statusPorLimiar("fc", v, null, cfg);
      break;
    }
    case "ecg": {
      const fc = Number(extra.fc) || base.fc;
      const ritmo = temManual && ["sinusal", "taquicardia", "bradicardia", "fa"].includes(String(manual)) ? String(manual) : base.ritmo;
      const it = interpretarEcg(ritmo, fc, cfg);
      m.valor = fc; m.texto = it.texto; m.status = it.status;
      m.dados = { ritmo: it.ritmo, chave: it.chave, fc, frequenciaAmostragem: 100, duracaoSeg: 10, derivacao: "DII", amostras: gerarEcg(ritmo, fc), aviso: "Interpretação automática simulada — requer laudo médico" };
      break;
    }
    case "altura": {
      const v = temManual ? Number(manual) : arred(base.altura ?? perfil?.altura ?? 1.70, 2);
      exigir(v > 0.4 && v < 2.5, "Altura inválida (em metros, ex.: 1,70).");
      m.valor = v; m.texto = v.toFixed(2).replace(".", ",");
      m.status = "normal";
      break;
    }
    case "peso": {
      const v = temManual ? Number(manual) : arred(j(base.peso ?? perfil?.peso ?? 70, 0.4));
      exigir(v > 2 && v < 400, "Peso inválido.");
      m.valor = v; m.texto = v.toFixed(1).replace(".", ",");
      m.status = "normal";
      break;
    }
    case "imc": {
      const peso = Number(extra.peso), alt = Number(extra.altura);
      exigir(peso > 0 && alt > 0, "Peso e altura são necessários para o IMC.");
      const v = arred(peso / (alt * alt));
      m.valor = v; m.texto = v.toFixed(1).replace(".", ",");
      m.classe = classeImc(v);
      m.status = statusPorLimiar("imc", v, null, cfg);
      break;
    }
    default:
      throw new ErroApi("Parâmetro desconhecido: " + par);
  }
  return m;
}

// Reavalia o status de medições recebidas do totem (o servidor é quem decide)
function normalizarMedicoes(med: any, cfg: Config) {
  const out: Record<string, any> = {};
  const num = (x: any) => (x === null || x === undefined || x === "" ? null : Number(x));
  for (const par of ["pa", "temperatura", "spo2", "fr", "fc", "altura", "peso"]) {
    const m = med?.[par];
    if (!m || num(m.valor) === null) continue;
    const v = num(m.valor)!, v2 = num(m.valor2);
    out[par] = {
      parametro: par, codigo: LOINC[par], unidade: UNIDADE[par], faixa: FAIXA[par], valor: v, valor2: v2,
      texto: par === "pa" ? `${v}/${v2}` : (par === "temperatura" ? v.toFixed(1).replace(".", ",") : String(v)),
      status: statusPorLimiar(par, v, v2, cfg), manual: !!m.manual,
    };
  }
  if (med?.ecg?.dados) {
    const fc = num(med.ecg.dados.fc) ?? out.fc?.valor ?? 75;
    const it = interpretarEcg(med.ecg.dados.ritmo ?? "sinusal", fc, cfg);
    const amostras = Array.isArray(med.ecg.dados.amostras) ? med.ecg.dados.amostras.slice(0, 1200).map(Number) : gerarEcg(it.ritmo, fc);
    out.ecg = { parametro: "ecg", codigo: LOINC.ecg, unidade: "", faixa: FAIXA.ecg, valor: fc, texto: it.texto, status: it.status,
      dados: { ritmo: it.ritmo, chave: it.chave, fc, frequenciaAmostragem: 100, duracaoSeg: 10, derivacao: "DII", amostras, aviso: "Interpretação automática simulada — requer laudo médico" } };
  }
  if (out.peso && out.altura) {
    out.imc = medir("imc", "normal", null, null, cfg, { peso: out.peso.valor, altura: out.altura.valor });
  }
  return out;
}

// =====================================================================
// CLASSIFICAÇÃO DE RISCO (motor de regras simples e transparente)
// A cor é SUGESTÃO — a enfermagem confirma ou reclassifica no CRM.
// =====================================================================
function classificarRisco(q: any, med: Record<string, any>, idade: number, gestante: boolean, cfg: Config) {
  const L = cfg.limiares;
  const motivos: { cor: string; regra: string; texto: string }[] = [];
  const add = (cor: string, regra: string, texto: string) => motivos.push({ cor, regra, texto });
  const al = q?.alarmes ?? {};
  const sint: string[] = q?.sintomas ?? [];
  const pre: string[] = q?.preexistentes ?? [];
  const dor = Number(q?.dor ?? 0);
  const v = (p: string) => med[p]?.valor as number | undefined;
  const st = (p: string) => med[p]?.status as string | undefined;
  const febre = (v("temperatura") ?? 0) >= L.temperatura.atencaoAlto || (sint.includes("febre") && v("temperatura") === undefined);

  // Sinais de alarme declarados
  if (al.sinaisNeurologicos) add("vermelho", "alarme_neurologico", "Fraqueza/formigamento de um lado ou fala enrolada (sinal de alarme)");
  if (al.faltaArIntensa && (v("spo2") ?? 100) < L.spo2.alertaAbaixo) add("vermelho", "falta_ar_hipoxia", "Falta de ar intensa com SpO₂ baixa");
  if (al.dorPeitoAgora && (st("pa") === "alerta" || st("spo2") === "alerta")) add("vermelho", "dor_peito_instavel", "Dor no peito com PA ou SpO₂ em alerta");
  if (al.dorPeitoAgora) add("laranja", "alarme_dor_peito", "Dor no peito agora (sinal de alarme)");
  if (al.faltaArIntensa) add("laranja", "alarme_falta_ar", "Falta de ar intensa (sinal de alarme)");
  if (al.sangramentoIntenso) add("laranja", "alarme_sangramento", "Sangramento intenso (sinal de alarme)");
  if (al.desmaioHoje) add("laranja", "alarme_desmaio", "Desmaio hoje (sinal de alarme)");

  // Sinais vitais
  if ((v("spo2") ?? 100) < 85) add("vermelho", "spo2_critica", `SpO₂ ${v("spo2")} % (muito baixa)`);
  else if (st("spo2") === "alerta") add("laranja", "spo2_alerta", `SpO₂ ${v("spo2")} % (alerta)`);
  else if (st("spo2") === "atencao") add("amarelo", "spo2_atencao", `SpO₂ ${v("spo2")} % (atenção)`);
  if (st("pa") === "alerta") add("laranja", "pa_alerta", `PA ${med.pa.texto} mmHg (alerta)`);
  if (st("fc") === "alerta") add("laranja", "fc_alerta", `FC ${v("fc")} bpm (alerta)`);
  if (st("fr") === "alerta") add("laranja", "fr_alerta", `FR ${v("fr")} irpm (alerta)`);
  if ((v("temperatura") ?? 36.5) < L.temperatura.alertaBaixo) add("laranja", "hipotermia", `Temperatura ${med.temperatura.texto} °C (baixa)`);
  else if ((v("temperatura") ?? 0) >= L.temperatura.alertaAlto) add("amarelo", "febre_alta", `Temperatura ${med.temperatura.texto} °C (febre alta)`);
  if (med.ecg?.dados?.ritmo === "fa") add("amarelo", "ecg_fa", "ECG: fibrilação atrial (simulada)");

  // Combinações
  if (febre && idade >= L.febreIdade) add("amarelo", "febre_idoso", `Febre + idade ≥ ${L.febreIdade} anos`);
  if (febre && (pre.includes("imunossupressao") || pre.includes("cancer"))) add("laranja", "febre_imunossuprimido", "Febre em paciente com imunossupressão/câncer");
  if (gestante && med.pa && (med.pa.valor >= 140 || (med.pa.valor2 ?? 0) >= 90)) add("laranja", "gestante_pa", "Gestante com PA ≥ 140/90");
  if (gestante && sint.includes("dor_abdominal")) add("amarelo", "gestante_dor_abdominal", "Gestante com dor abdominal");
  if (dor >= L.dorIntensa) add("amarelo", "dor_intensa", `Dor ${dor}/10 (intensa)`);

  // Atenção leve
  const atencao = ["pa", "fc", "fr", "temperatura"].filter((p) => st(p) === "atencao");
  if (atencao.length) add("verde", "vitais_atencao", "Sinais vitais em atenção: " + atencao.map((p) => p.toUpperCase()).join(", "));
  if (sint.length) add("verde", "sintomas", "Sintomas presentes sem sinais de gravidade");
  if (dor >= 4 && dor < L.dorIntensa) add("verde", "dor_moderada", `Dor ${dor}/10`);

  let cor = "azul";
  for (const m of motivos) if (RANK_COR[m.cor] < RANK_COR[cor]) cor = m.cor;
  if (!motivos.length) {
    const rotina = CATALOGOS.motivosRotina.includes(q?.motivo);
    if (!rotina && q?.motivo) cor = "verde", add("verde", "demanda_espontanea", "Demanda sem sinais de gravidade");
    else add("azul", "rotina", "Demanda de rotina, sem sintomas e sinais vitais normais");
  }
  motivos.sort((a, b) => RANK_COR[a.cor] - RANK_COR[b.cor]);
  return { cor, motivos };
}

// =====================================================================
// SELOS DE PREFERÊNCIA LEGAL (Lei 10.048/2000, red. Lei 14.626/2023)
// Nível A: 80+ · B: demais prioritários · C: doador de sangue · D: geral
// =====================================================================
const SELO_INFO: Record<string, { rotulo: string; nivel: "A" | "B" | "C"; criterio: string }> = {
  idoso80: { rotulo: "Prioridade especial (pessoa idosa 80+)", nivel: "A", criterio: "idoso80" },
  idoso60: { rotulo: "Prioridade (pessoa idosa)", nivel: "B", criterio: "idoso60" },
  gestante: { rotulo: "Gestante", nivel: "B", criterio: "gestante" },
  lactante: { rotulo: "Lactante", nivel: "B", criterio: "lactante" },
  criancaColo: { rotulo: "Criança de colo", nivel: "B", criterio: "criancaColo" },
  pcd: { rotulo: "Pessoa com deficiência", nivel: "B", criterio: "pcd" },
  tea: { rotulo: "Pessoa com TEA", nivel: "B", criterio: "tea" },
  mobilidade: { rotulo: "Mobilidade reduzida", nivel: "B", criterio: "mobilidade" },
  obeso: { rotulo: "Pessoa com obesidade", nivel: "B", criterio: "obeso" },
  doador: { rotulo: "Doador de sangue", nivel: "C", criterio: "doador" },
};

function selo(codigo: string, origem: "automatico" | "autodeclarado", detalhe?: string) {
  const i = SELO_INFO[codigo];
  return { codigo, rotulo: i.rotulo, nivel: i.nivel, origem, confirmado: origem === "automatico" ? true : null, detalhe: detalhe ?? null };
}

function calcularSelos(idade: number, prefs: any, imc: number | null, cfg: Config) {
  const s: any[] = [];
  if (idade >= 80) s.push(selo("idoso80", "automatico", `${idade} anos`));
  else if (idade >= 60) s.push(selo("idoso60", "automatico", `${idade} anos`));
  const sim = (x: any) => x === true || x === "sim";
  if (sim(prefs?.gestante)) s.push(selo("gestante", "autodeclarado", prefs?.gestanteSemanas ? `${prefs.gestanteSemanas} semanas` : undefined));
  if (sim(prefs?.lactante)) s.push(selo("lactante", "autodeclarado"));
  if (sim(prefs?.criancaColo)) {
    const ic = Number(prefs?.criancaColoIdade ?? 0);
    if (ic <= cfg.criancaColoIdadeMax) s.push(selo("criancaColo", "autodeclarado", `criança com ${ic < 1 ? "menos de 1 ano" : ic + " ano(s)"}`));
  }
  if (prefs?.deficiencia && !["nao", "nao_informar", false].includes(prefs.deficiencia)) s.push(selo("pcd", "autodeclarado", String(prefs.deficiencia)));
  if (sim(prefs?.tea)) s.push(selo("tea", "autodeclarado"));
  if (sim(prefs?.mobilidade)) s.push(selo("mobilidade", "autodeclarado"));
  if (imc != null && imc >= cfg.imcCorte) s.push(selo("obeso", "automatico", `IMC ${String(imc).replace(".", ",")} (corte ${cfg.imcCorte})`));
  if (sim(prefs?.doador)) s.push(selo("doador", "autodeclarado", `válido por ${cfg.doadorValidadeDias} dias — confirmar comprovante`));
  return s;
}

function nivelPreferencia(selos: any[], cfg: Config): "A" | "B" | "C" | "D" {
  const validos = selos.filter((x) => x.confirmado !== false && (cfg.criterios as any)[SELO_INFO[x.codigo]?.criterio] !== false);
  if (validos.some((x) => x.nivel === "A")) return "A";
  if (validos.some((x) => x.nivel === "B")) return "B";
  if (validos.some((x) => x.nivel === "C")) return "C";
  return "D";
}

function prefixoSenha(cor: string | null, nivel: string): string {
  if (cor === "vermelho" || cor === "laranja") return "E";
  return ({ A: "P", B: "R", C: "D", D: "N" } as any)[nivel] ?? "N";
}

const NOME_NIVEL: Record<string, string> = { A: "Prioridade 80+", B: "Preferencial", C: "Doador de sangue", D: "Geral" };

// =====================================================================
// FILA — núcleo do sistema
// 1) risco clínico · 2) preferência legal (A>B>C>D) · 3) ordem de chegada
// 4) antiestagnação: passou do tempo máximo da cor → topo da cor
// Modo intercalar opcional (ex.: 2 preferenciais : 1 geral) dentro da cor.
// =====================================================================
function corEfetiva(a: any): string | null {
  return a.corFinal ?? a.corSugerida ?? null;
}

function ordenarFila(itens: any[], cfg: Config, agora: Date) {
  const enriquecidos = itens.map((a) => {
    const cor = corEfetiva(a);
    const esperaMin = Math.floor((agora.getTime() - new Date(a.chegadaEm).getTime()) / 60000);
    const lim = cor ? (cfg.esperaMaxMin as any)[cor] ?? 0 : 0;
    const estagnado = lim > 0 && esperaMin > lim;
    return { ...a, cor, esperaMin, estagnado, rankCor: cor ? RANK_COR[cor] : 3 };
  });
  const porChegada = (x: any, y: any) => new Date(x.chegadaEm).getTime() - new Date(y.chegadaEm).getTime();
  const resultado: any[] = [];
  for (let r = 0; r <= 4; r++) {
    const grupo = enriquecidos.filter((x) => x.rankCor === r);
    const est = grupo.filter((x) => x.estagnado).sort(porChegada);
    const resto = grupo.filter((x) => !x.estagnado).sort((x, y) =>
      x.nivelPreferencia === y.nivelPreferencia ? porChegada(x, y) : x.nivelPreferencia.localeCompare(y.nivelPreferencia));
    let ordenado = resto;
    if (cfg.intercalar?.ativo) {
      const pref = resto.filter((x) => x.nivelPreferencia !== "D");
      const ger = resto.filter((x) => x.nivelPreferencia === "D");
      const p = Math.max(1, Number(cfg.intercalar.preferenciais) || 2), g = Math.max(1, Number(cfg.intercalar.gerais) || 1);
      ordenado = [];
      while (pref.length || ger.length) {
        for (let i = 0; i < p && pref.length; i++) ordenado.push(pref.shift());
        for (let i = 0; i < g && ger.length; i++) ordenado.push(ger.shift());
      }
    }
    resultado.push(...est, ...ordenado);
  }
  return resultado.map((a, i) => {
    const partes = [a.cor ? NOME_COR[a.cor] : "Sem classificação"];
    partes.push(NOME_NIVEL[a.nivelPreferencia] ?? "Geral");
    partes.push("chegou " + horaEm(cfg.fuso, a.chegadaEm));
    if (a.estagnado) partes.push(`⚠ espera de ${a.esperaMin} min acima do limite`);
    if (cfg.intercalar?.ativo) partes.push("modo intercalar");
    return { ...a, posicao: i + 1, motivoPosicao: partes.join(" · ") };
  });
}

function elegivelMedico(a: any, cfg: Config): boolean {
  if (a.status === "aguardando_medico") return true;
  if (a.status !== "aguardando_triagem") return false;
  const cor = corEfetiva(a);
  return !cfg.exigirTriagemEnfermagem || cor === "vermelho" || cor === "laranja";
}

// =====================================================================
// SESSÕES E AUDITORIA
// =====================================================================
async function criarSessao(tipo: "cidadao" | "equipe", refId: string, perfil: string | null, origem: string, minutos: number) {
  const token = tokenNovo();
  await sql`insert into sessoes (token, tipo, "refId", perfil, origem, "expiraEm")
            values (${token}, ${tipo}, ${refId}, ${perfil}, ${origem}, now() + make_interval(mins => ${minutos}))`;
  if (Math.random() < 0.1) await sql`delete from sessoes where "expiraEm" < now() - interval '1 day'`;
  return token;
}

async function lerSessao(token: string | undefined) {
  if (!token) return null;
  const r = await sql`select token, tipo, "refId", perfil, origem from sessoes where token = ${token} and "expiraEm" > now()`;
  return r[0] ?? null;
}

async function auditar(ctx: Ctx, acao: string, alvo: { pacienteId?: string | null; atendimentoId?: string | null; detalhe?: any } = {}) {
  const u = ctx.usuario;
  await sql`insert into auditoria ("usuarioId", "usuarioNome", perfil, acao, "pacienteId", "atendimentoId", unidade, detalhe)
            values (${u?.id ?? null}, ${u?.nome ?? ctx.quem ?? "sistema"}, ${u?.perfil ?? ctx.perfilQuem ?? "sistema"}, ${acao},
                    ${alvo.pacienteId ?? null}, ${alvo.atendimentoId ?? null}, ${ctx.cfg.unidade}, ${sql.json(alvo.detalhe ?? {})})`;
}

// =====================================================================
// LEITURA DE ATENDIMENTOS / REGISTRO DE TRIAGEM
// =====================================================================
function normAtendimento(a: any) {
  if (!a) return a;
  return { ...a, dia: isoData(a.dia) };
}

async function atendimentoPorId(id: string) {
  exigir(/^[0-9a-f-]{36}$/i.test(String(id)), "Atendimento inválido.");
  const r = await sql`select * from atendimentos where id = ${id}`;
  exigir(r.length, "Atendimento não encontrado.", 404);
  return normAtendimento(r[0]);
}

async function montarRegistro(id: string, cfg: Config) {
  const a = await atendimentoPorId(id);
  const p = (await sql`select ${COLS_PACIENTE} from pacientes where id = ${a.pacienteId}`)[0];
  const obs = await sql`select id, parametro, codigo, valor, valor2, "valorTexto", unidade, status, origem, dados, "registradoPor", "registradoEm"
                        from observacoes where "atendimentoId" = ${id} order by "registradoEm"`;
  const totem = a.totemId ? (await sql`select id, nome from totens where id = ${a.totemId}`)[0] : null;
  const pedidos = await sql`select id, tipo, status, itens, senha, local, chamadas, "criadoEm", "chamadoEm", "concluidoEm", "responsavelNome", observacao
                            from pedidos where "atendimentoId" = ${id} order by tipo`;
  return {
    pedidos,
    atendimento: { ...a, cor: corEfetiva(a), horaChegada: horaEm(cfg.fuso, a.chegadaEm) },
    paciente: pacientePublico(p, a.dia),
    observacoes: obs,
    totem,
    unidade: cfg.unidade,
    aviso: "Triagem automatizada de apoio. Não substitui avaliação profissional.",
    simulacao: "AMBIENTE DE SIMULAÇÃO — DADOS FICTÍCIOS",
  };
}

async function historicoPaciente(pacienteId: string, excetoId: string | null) {
  const atend = await sql`select id, protocolo, dia, senha, origem, "chegadaEm", status, "corSugerida", "corFinal", questionario, consulta, "medicoNome", "fimEm", "envioStatus"
                          from atendimentos where "pacienteId" = ${pacienteId} ${excetoId ? sql`and id <> ${excetoId}` : sql``}
                          order by "chegadaEm" desc limit 40`;
  const series = await sql`select parametro, valor, valor2, origem, "registradoEm" from observacoes
                           where "pacienteId" = ${pacienteId} and parametro in ('pa','peso','imc','glicemia','fc','spo2','temperatura')
                           order by "registradoEm" asc limit 600`;
  return { atendimentos: atend.map(normAtendimento), series };
}

// Simula o envio ao prontuário nacional, com falha configurável e fila de reenvio
async function processarReenvios(cfg: Config, pacienteId?: string) {
  const pend = await sql`select id, "pacienteId", "envioTentativas" from atendimentos
                         where "envioStatus" = 'pendente' and consentimento = true
                         ${pacienteId ? sql`and "pacienteId" = ${pacienteId}` : sql``} limit 20`;
  for (const p of pend) {
    const ok = p.envioTentativas >= 2 || Math.random() * 100 >= cfg.falhaEnvioPct;
    if (ok) {
      await sql`update atendimentos set "envioStatus" = 'enviado', "enviadoEm" = now(), "envioTentativas" = "envioTentativas" + 1, "atualizadoEm" = now() where id = ${p.id}`;
      await sql`insert into auditoria ("usuarioNome", perfil, acao, "pacienteId", "atendimentoId", unidade, detalhe)
                values ('sistema', 'sistema', 'enviado_prontuario', ${p.pacienteId}, ${p.id}, ${cfg.unidade}, ${sql.json({ reenvio: true })})`;
    } else {
      await sql`update atendimentos set "envioTentativas" = "envioTentativas" + 1 where id = ${p.id}`;
    }
  }
}

function statusEnvioInicial(consentimento: boolean, cfg: Config): "enviado" | "pendente" | "local" {
  if (!consentimento) return "local";
  return Math.random() * 100 < cfg.falhaEnvioPct ? "pendente" : "enviado";
}

async function proximaSenha(tx: any, dia: string, prefixo: string): Promise<string> {
  const r = await tx`insert into contadores_senha (dia, prefixo, ultimo) values (${dia}, ${prefixo}, 1)
                     on conflict (dia, prefixo) do update set ultimo = contadores_senha.ultimo + 1
                     returning ultimo`;
  return prefixo + String(r[0].ultimo).padStart(3, "0");
}

async function previsaoEspera(cfg: Config, cor: string | null, nivel: string, dia: string): Promise<number> {
  const fila = await sql`select id, "chegadaEm", "corSugerida", "corFinal", "nivelPreferencia", status
                         from atendimentos where dia = ${dia} and status in ${sql(STATUS_ESPERA)}`;
  const fake = { id: "novo", chegadaEm: new Date().toISOString(), corSugerida: cor, corFinal: null, nivelPreferencia: nivel, status: "aguardando_triagem" };
  const ord = ordenarFila([...fila, fake], cfg, new Date());
  const pos = ord.findIndex((x) => x.id === "novo");
  return Math.round(((pos + 1) * cfg.minutosPorAtendimento) / Math.max(1, cfg.consultoriosAtivos));
}

// =====================================================================
// CRIAÇÃO DE ATENDIMENTO (usada pelo totem, recepção e simulação)
// =====================================================================
async function criarAtendimento(ctx: Ctx, args: {
  paciente: any; origem: string; totemId: string | null; consentimento: boolean; questionario: any;
  prefs: any; medicoes: Record<string, any>; interrompido: boolean; chegadaEm?: Date; dia?: string; semRisco?: boolean;
  statusFinal?: string; consulta?: any;
}) {
  const cfg = ctx.cfg;
  const dia = args.dia ?? hojeEm(cfg.fuso, args.chegadaEm ?? new Date());
  const p = args.paciente;
  const idade = idadeEm(p.dataNascimento, dia);
  const imc = args.medicoes.imc?.valor ?? null;
  const selos = calcularSelos(idade, args.prefs, imc, cfg);
  const nivel = nivelPreferencia(selos, cfg);
  const gestante = args.prefs?.gestante === true || args.prefs?.gestante === "sim";
  const risco = args.semRisco ? { cor: null as any, motivos: [] as any[] } : classificarRisco(args.questionario, args.medicoes, idade, gestante, cfg);
  const prefixo = prefixoSenha(risco.cor, nivel);
  const alarme = Object.values(args.questionario?.alarmes ?? {}).some(Boolean);
  const previsao = args.origem === "historico" ? null : await previsaoEspera(cfg, risco.cor, nivel, dia);
  const envio = args.origem === "historico" ? (args.consentimento ? "enviado" : "local") : statusEnvioInicial(args.consentimento, cfg);
  const chegada = args.chegadaEm ?? new Date();
  const acompanhante = args.prefs?.acompanhante === true || args.prefs?.acompanhante === "sim";

  const id = await sql.begin(async (tx: any) => {
    const senha = await proximaSenha(tx, dia, prefixo);
    const linha: any = {
      protocolo: protocoloNovo(dia), pacienteId: p.id, dia, senha, prefixo, origem: args.origem, totemId: args.totemId,
      chegadaEm: chegada, status: args.statusFinal ?? "aguardando_triagem", idade, corSugerida: risco.cor,
      corMotivos: sql.json(risco.motivos), selos: sql.json(selos), nivelPreferencia: nivel, acompanhante,
      questionario: sql.json({ ...(args.questionario ?? {}), preferencias: args.prefs ?? {} }), alarme, interrompido: !!args.interrompido,
      consentimento: !!args.consentimento, previsaoMin: previsao, envioStatus: envio,
      enviadoEm: envio === "enviado" ? chegada : null,
    };
    if (args.statusFinal === "finalizado") {
      Object.assign(linha, { corFinal: risco.cor, corConfirmadaPor: "Enf. (histórico)", chamadoEm: chegada, inicioEm: chegada,
        fimEm: new Date(chegada.getTime() + 20 * 60000), consulta: sql.json(args.consulta ?? {}), medicoNome: args.consulta?.medico ?? null, chamadas: 1 });
    }
    const r = await tx`insert into atendimentos ${tx(linha)} returning id`;
    const atId = r[0].id;
    for (const m of Object.values(args.medicoes)) {
      await tx`insert into observacoes ("atendimentoId", "pacienteId", parametro, codigo, valor, valor2, "valorTexto", unidade, status, origem, dados, "registradoEm")
               values (${atId}, ${p.id}, ${m.parametro}, ${m.codigo ?? null}, ${m.valor ?? null}, ${m.valor2 ?? null}, ${m.texto ?? null},
                       ${m.unidade ?? null}, ${m.status ?? null}, ${args.origem === "historico" ? "historico" : "totem"},
                       ${m.dados ? tx.json(m.dados) : null}, ${chegada})`;
    }
    if (args.origem !== "historico") {
      for (const fin of ["triagem_unidade", "prontuario_nacional", "epidemiologia"]) {
        const aceito = fin === "triagem_unidade" ? true : !!args.consentimento;
        await tx`insert into consentimentos ("pacienteId", "atendimentoId", finalidade, versao, aceito, origem)
                 values (${p.id}, ${atId}, ${fin}, ${cfg.versaoTermo}, ${aceito}, ${args.origem})`;
      }
    }
    return atId;
  });
  return id as string;
}

// =====================================================================
// CONTEXTO
// =====================================================================
type Ctx = {
  dados: any;
  sessao: any;
  usuario?: { id: string; nome: string; perfil: string; login: string; consultorio: string | null };
  paciente?: any;
  cfg: Config;
  quem?: string;
  perfilQuem?: string;
};

// =====================================================================
// AÇÕES — PÚBLICAS
// =====================================================================
async function configPublica(ctx: Ctx) {
  const c = ctx.cfg;
  const totens = await sql`select id, nome from totens where ativo order by id`;
  return {
    unidade: c.unidade, fuso: c.fuso, totens, inatividadeSeg: c.inatividadeSeg, afericaoSeg: c.afericaoSeg,
    painelExibicao: c.painelExibicao, versaoTermo: c.versaoTermo, criancaColoIdadeMax: c.criancaColoIdadeMax,
    doadorValidadeDias: c.doadorValidadeDias, imcCorte: c.imcCorte, limiares: c.limiares, esperaMaxMin: c.esperaMaxMin,
    catalogos: CATALOGOS, hoje: hojeEm(c.fuso),
    aviso: "Todo limiar é parâmetro de demonstração, não validado clinicamente.",
  };
}

async function contasTeste(ctx: Ctx) {
  const dia = hojeEm(ctx.cfg.fuso);
  const ps = await sql`select ${COLS_PACIENTE} from pacientes where teste order by "nomeCivil"`;
  const eq = await sql`select login, nome, perfil, consultorio from usuarios where ativo order by perfil, login`;
  return {
    senhaCidadao: "teste123",
    senhaEquipe: "demo123",
    pacientes: ps.map((p: any) => ({ ...pacientePublico(p, dia), resumo: p.perfilDemo?.resumo ?? "" })),
    equipe: eq,
  };
}

async function cidadaoLogin(ctx: Ctx) {
  const d = ctx.dados ?? {};
  const cpf = soDigitos(d.cpf);
  const modo = d.modo ?? "cpf_nasc";
  let p: any;
  if (modo === "qr") {
    exigir(d.pacienteId, "Escolha a conta de teste para simular a leitura do QR code.");
    p = (await sql`select ${COLS_PACIENTE}, "senhaHash" from pacientes where id = ${d.pacienteId} and teste`)[0];
  } else {
    exigir(cpf.length === 11, "Informe um CPF com 11 dígitos.");
    p = (await sql`select ${COLS_PACIENTE}, "senhaHash" from pacientes where cpf = ${cpf} and teste`)[0];
  }
  exigir(p, "CPF não encontrado na base FICTÍCIA. Use uma das contas de teste listadas — não digite CPF real.", 404);
  if (modo === "cpf_nasc") {
    exigir(String(d.nascimento ?? "") === p.dataNascimento, "Data de nascimento não confere com a conta de teste.", 401);
  } else if (modo === "conta") {
    exigir((await sha256(String(d.senha ?? ""))) === p.senhaHash, "Senha do Portal do Governo (fictícia) incorreta.", 401);
  }
  const origem = d.origem === "portal" ? "portal" : "totem";
  const token = await criarSessao("cidadao", p.id, null, origem, origem === "portal" ? 120 : 20);
  const dia = hojeEm(ctx.cfg.fuso);
  const pub = pacientePublico(p, dia);
  ctx.quem = pub.nomeExibicao;
  ctx.perfilQuem = "cidadao";
  await auditar(ctx, "login_cidadao", { pacienteId: p.id, detalhe: { origem, modo } });
  const aberto = await sql`select id, senha, status from atendimentos where "pacienteId" = ${p.id} and dia = ${dia} and status in ${sql(STATUS_ABERTO)} limit 1`;
  const selosIdade = calcularSelos(pub.idade, {}, null, ctx.cfg);
  return {
    sessao: token,
    paciente: pub,
    selosIdade,
    perguntasPreferencia: perguntasAplicaveis(p.sexo, pub.idade),
    cenarioPadrao: p.perfilDemo?.cenario ?? "normal",
    atendimentoAberto: aberto[0] ?? null,
  };
}

async function equipeLogin(ctx: Ctx) {
  const d = ctx.dados ?? {};
  const u = (await sql`select id, login, nome, perfil, consultorio, "senhaHash" from usuarios where login = ${String(d.login ?? "").trim().toLowerCase()} and ativo`)[0];
  exigir(u && (await sha256(String(d.senha ?? ""))) === u.senhaHash, "Login ou senha incorretos (use as contas de teste).", 401);
  const token = await criarSessao("equipe", u.id, u.perfil, "crm", 12 * 60);
  ctx.usuario = { id: u.id, nome: u.nome, perfil: u.perfil, login: u.login, consultorio: u.consultorio };
  await auditar(ctx, "login_equipe", { detalhe: { login: u.login } });
  return { sessao: token, usuario: ctx.usuario };
}

async function sessaoSair(ctx: Ctx) {
  if (ctx.sessao?.token) await sql`delete from sessoes where token = ${ctx.sessao.token}`;
  return { saiu: true };
}

async function totemPing(ctx: Ctx) {
  const id = String(ctx.dados?.totemId ?? "");
  await sql`update totens set "ultimoSinal" = now() where id = ${id}`;
  return { ok: true };
}

async function totemAjuda(ctx: Ctx) {
  const id = String(ctx.dados?.totemId ?? "");
  const t = (await sql`select id, nome from totens where id = ${id}`)[0];
  exigir(t, "Totem desconhecido.");
  const num = id.split("-").pop();
  const msg = `Paciente precisa de ajuda no Totem ${num}`;
  await sql`insert into alertas (tipo, "totemId", mensagem) values ('ajuda', ${id}, ${msg})`;
  ctx.quem = t.nome;
  ctx.perfilQuem = "totem";
  await auditar(ctx, "ajuda_solicitada", { detalhe: { totemId: id } });
  return { mensagem: msg };
}

async function painelEstado(ctx: Ctx) {
  const dia = hojeEm(ctx.cfg.fuso);
  const r = await sql`select * from (
                        select a.id, a.senha, 'Consultório ' || coalesce(a.consultorio, '1') as local, 'consulta' as tipo, a.chamadas, a."ultimaChamadaEm",
                               p."nomeCivil", p."nomeSocial"
                        from atendimentos a join pacientes p on p.id = a."pacienteId"
                        where a.dia = ${dia} and a."ultimaChamadaEm" is not null
                        union all
                        select d.id, d.senha, coalesce(d.local, ''), d.tipo, d.chamadas, d."ultimaChamadaEm", p."nomeCivil", p."nomeSocial"
                        from pedidos d join pacientes p on p.id = d."pacienteId"
                        where d.dia = ${dia} and d."ultimaChamadaEm" is not null
                      ) x order by x."ultimaChamadaEm" desc limit 6`;
  const curto = (x: any) => {
    const n = String(x.nomeSocial || x.nomeCivil).trim().split(/\s+/);
    return n[0] + (n.length > 1 ? " " + n[n.length - 1][0] + "." : "");
  };
  return {
    exibicao: ctx.cfg.painelExibicao,
    unidade: ctx.cfg.unidade,
    chamadas: r.map((x: any) => ({
      id: x.id, senha: x.senha, local: x.local, tipo: x.tipo, chamadas: x.chamadas, chamadaEm: x.ultimaChamadaEm,
      nome: ctx.cfg.painelExibicao === "primeiroNome" ? curto(x) : null,
      chave: x.id + ":" + x.chamadas,
    })),
  };
}

// =====================================================================
// AÇÕES — CIDADÃO (totem e portal)
// =====================================================================
async function totemMedir(ctx: Ctx) {
  const d = ctx.dados ?? {};
  const cen = d.cenario || ctx.paciente.perfilDemo?.cenario || "normal";
  return medir(String(d.parametro), cen, ctx.paciente.perfilDemo, d.valorManual, ctx.cfg, d);
}

async function totemFinalizar(ctx: Ctx) {
  const d = ctx.dados ?? {};
  const p = ctx.paciente;
  const dia = hojeEm(ctx.cfg.fuso);
  const aberto = await sql`select senha from atendimentos where "pacienteId" = ${p.id} and dia = ${dia} and status in ${sql(STATUS_ABERTO)} limit 1`;
  exigir(!aberto.length, `Você já tem a senha ${aberto[0]?.senha} aguardando atendimento hoje. Procure a recepção.`, 409);
  const totemId = String(d.totemId ?? "TOT-UBS01-01");
  const medicoes = normalizarMedicoes(d.medicoes ?? {}, ctx.cfg);
  ctx.quem = p.nomeSocial || p.nomeCivil;
  ctx.perfilQuem = "cidadao";
  const id = await criarAtendimento(ctx, {
    paciente: p, origem: "totem", totemId, consentimento: !!d.consentimento, questionario: d.questionario ?? {},
    prefs: d.preferencias ?? {}, medicoes, interrompido: !!d.interrompido,
  });
  const reg = await montarRegistro(id, ctx.cfg);
  await auditar(ctx, "triagem_totem_concluida", {
    pacienteId: p.id, atendimentoId: id,
    detalhe: { totemId, senha: reg.atendimento.senha, cor: reg.atendimento.corSugerida, envio: reg.atendimento.envioStatus, interrompido: !!d.interrompido },
  });
  if (reg.atendimento.envioStatus === "enviado") {
    await auditar(ctx, "enviado_prontuario", { pacienteId: p.id, atendimentoId: id, detalhe: { reenvio: false } });
  }
  return reg;
}

async function totemCancelar(ctx: Ctx) {
  ctx.quem = ctx.paciente?.nomeSocial || ctx.paciente?.nomeCivil;
  ctx.perfilQuem = "cidadao";
  await auditar(ctx, "sessao_totem_encerrada", { pacienteId: ctx.paciente?.id, detalhe: { motivo: ctx.dados?.motivo ?? "cancelado", dadosApagados: true } });
  await sql`delete from sessoes where token = ${ctx.sessao.token}`;
  return { encerrado: true };
}

async function portalResumo(ctx: Ctx) {
  const p = ctx.paciente;
  await processarReenvios(ctx.cfg, p.id);
  const dia = hojeEm(ctx.cfg.fuso);
  const atend = await sql`select id, protocolo, dia, senha, origem, "totemId", "chegadaEm", status, "corSugerida", "corFinal", selos,
                                 consulta, "medicoNome", "fimEm", "envioStatus", questionario
                          from atendimentos where "pacienteId" = ${p.id} and "envioStatus" = 'enviado' order by "chegadaEm" desc`;
  const pendentes = await sql`select id, senha, "chegadaEm", "envioStatus", "envioTentativas" from atendimentos
                              where "pacienteId" = ${p.id} and "envioStatus" = 'pendente'`;
  const auto = await sql`select id, parametro, valor, valor2, unidade, status, "registradoEm" from observacoes
                         where "pacienteId" = ${p.id} and origem = 'paciente' order by "registradoEm" desc limit 50`;
  const series = await sql`select parametro, valor, valor2, origem, "registradoEm" from observacoes o
                           where o."pacienteId" = ${p.id} and parametro in ('pa','peso','imc','glicemia')
                             and (o.origem = 'paciente' or exists (select 1 from atendimentos a where a.id = o."atendimentoId" and a."envioStatus" = 'enviado'))
                           order by "registradoEm" asc`;
  const cons = await sql`select id, finalidade, versao, aceito, origem, "registradoEm", "revogadoEm", "atendimentoId"
                         from consentimentos where "pacienteId" = ${p.id} order by "registradoEm" desc limit 60`;
  const acessos = await sql`select "criadoEm", "usuarioNome", perfil, acao, unidade, "atendimentoId"
                            from auditoria where "pacienteId" = ${p.id}
                              and acao in ('prontuario_visualizado','consulta_finalizada','risco_confirmado','risco_reclassificado','paciente_chamado','portal_visualizado',
                                           'medicacao_administrada','dispensacao_concluida','medicacao_chamado','farmacia_chamado')
                            order by "criadoEm" desc limit 60`;
  const proximos = await sql`select id, tipo, status, local, senha, chamadas, "criadoEm" from pedidos
                             where "pacienteId" = ${p.id} and dia = ${dia} and status in ('aguardando_etapa','aguardando','chamado','em_andamento')
                             order by tipo`;
  const pedidosPorAt = await sql`select "atendimentoId", tipo, status from pedidos where "pacienteId" = ${p.id}`;
  return {
    proximos,
    pedidosPorAtendimento: pedidosPorAt,
    paciente: pacientePublico(p, dia),
    linhaDoTempo: atend.map(normAtendimento),
    pendentes,
    autorregistros: auto,
    series,
    consentimentos: cons,
    acessos,
  };
}

async function portalRegistro(ctx: Ctx) {
  const a = await atendimentoPorId(ctx.dados?.atendimentoId);
  exigir(a.pacienteId === ctx.paciente.id, "Este registro não pertence a você.", 403);
  exigir(a.envioStatus === "enviado", "Este registro ainda não chegou ao prontuário nacional.", 409);
  ctx.quem = ctx.paciente.nomeSocial || ctx.paciente.nomeCivil;
  ctx.perfilQuem = "cidadao";
  await auditar(ctx, "portal_visualizado", { pacienteId: a.pacienteId, atendimentoId: a.id });
  return await montarRegistro(a.id, ctx.cfg);
}

async function portalAutorregistro(ctx: Ctx) {
  const d = ctx.dados ?? {};
  const par = String(d.parametro);
  exigir(["glicemia", "pa", "peso"].includes(par), "Indicador não permitido no autorregistro.");
  const v = Number(String(d.valor).replace(",", "."));
  const v2 = d.valor2 != null && d.valor2 !== "" ? Number(d.valor2) : null;
  if (par === "glicemia") exigir(v >= 20 && v <= 600, "Glicemia entre 20 e 600 mg/dL.");
  if (par === "pa") exigir(v > 50 && v < 260 && v2 && v2 > 30 && v2 < 160, "Informe sistólica e diastólica válidas.");
  if (par === "peso") exigir(v > 2 && v < 400, "Peso inválido.");
  const status = par === "peso" ? "normal" : statusPorLimiar(par, v, v2, ctx.cfg);
  const texto = par === "pa" ? `${v}/${v2}` : String(v);
  const r = await sql`insert into observacoes ("pacienteId", parametro, codigo, valor, valor2, "valorTexto", unidade, status, origem, "registradoPor")
                      values (${ctx.paciente.id}, ${par}, ${LOINC[par]}, ${v}, ${v2}, ${texto}, ${UNIDADE[par]}, ${status}, 'paciente', 'Informado pelo paciente')
                      returning id`;
  ctx.quem = ctx.paciente.nomeSocial || ctx.paciente.nomeCivil;
  ctx.perfilQuem = "cidadao";
  await auditar(ctx, "autorregistro", { pacienteId: ctx.paciente.id, detalhe: { parametro: par, valor: texto } });
  return { id: r[0].id, status };
}

async function portalRevogarConsentimento(ctx: Ctx) {
  const id = String(ctx.dados?.consentimentoId ?? "");
  const r = await sql`update consentimentos set "revogadoEm" = now()
                      where id = ${id} and "pacienteId" = ${ctx.paciente.id} and aceito and "revogadoEm" is null returning finalidade`;
  exigir(r.length, "Consentimento não encontrado ou já revogado.");
  ctx.quem = ctx.paciente.nomeSocial || ctx.paciente.nomeCivil;
  ctx.perfilQuem = "cidadao";
  await auditar(ctx, "consentimento_revogado", { pacienteId: ctx.paciente.id, detalhe: { consentimentoId: id, finalidade: r[0].finalidade } });
  return { revogado: true };
}

async function portalFhir(ctx: Ctx) {
  const id = ctx.dados?.atendimentoId;
  if (id) {
    const a = await atendimentoPorId(id);
    exigir(a.pacienteId === ctx.paciente.id, "Este registro não pertence a você.", 403);
    return await bundleFhir([a.id], ctx.cfg);
  }
  const ids = await sql`select id from atendimentos where "pacienteId" = ${ctx.paciente.id} and "envioStatus" = 'enviado' order by "chegadaEm"`;
  return await bundleFhir(ids.map((x: any) => x.id), ctx.cfg);
}

// =====================================================================
// AÇÕES — EQUIPE (CRM)
// =====================================================================
async function filaListar(ctx: Ctx) {
  const cfg = ctx.cfg;
  await processarReenvios(cfg);
  const dia = hojeEm(cfg.fuso);
  const rows = await sql`select a.id, a.protocolo, a.senha, a.prefixo, a.origem, a."totemId", a."chegadaEm", a.status, a.idade,
                                a."corSugerida", a."corFinal", a."corConfirmadaPor", a."corMotivos", a.selos, a."nivelPreferencia",
                                a.acompanhante, a.alarme, a.interrompido, a.consentimento, a."identidadeConfirmada", a.consultorio,
                                a.chamadas, a."chamadoEm", a."ultimaChamadaEm", a."medicoId", a."medicoNome", a."envioStatus", a."fimEm",
                                a."pacienteId", p."nomeCivil", p."nomeSocial", p.sexo
                         from atendimentos a join pacientes p on p.id = a."pacienteId"
                         where a.dia = ${dia} order by a."chegadaEm"`;
  const agora = new Date();
  const base = rows.map((r: any) => ({
    ...r,
    nome: r.nomeSocial || r.nomeCivil,
    nomeCivilDiferente: r.nomeSocial ? r.nomeCivil : null,
    horaChegada: horaEm(cfg.fuso, r.chegadaEm),
    corConfirmada: !!r.corFinal,
  }));
  const espera = ordenarFila(base.filter((r: any) => STATUS_ESPERA.includes(r.status)), cfg, agora)
    .map((r: any) => ({ ...r, elegivelMedico: elegivelMedico(r, cfg) }));
  const andamento = base.filter((r: any) => ["chamado", "em_atendimento"].includes(r.status))
    .map((r: any) => ({ ...r, cor: corEfetiva(r), esperaMin: Math.floor((agora.getTime() - new Date(r.chegadaEm).getTime()) / 60000) }));
  const encerrados = base.filter((r: any) => ["finalizado", "nao_compareceu", "cancelado"].includes(r.status))
    .map((r: any) => ({ ...r, cor: corEfetiva(r) })).reverse().slice(0, 40);
  const alertas = await sql`select id, tipo, "totemId", mensagem, "criadoEm" from alertas where "resolvidoEm" is null order by "criadoEm" desc limit 20`;
  const peds = await sql`select "atendimentoId", tipo, status from pedidos where dia = ${dia}`;
  const porAt: Record<string, any[]> = {};
  for (const x of peds) (porAt[x.atendimentoId] ??= []).push({ tipo: x.tipo, status: x.status });
  for (const lista of [espera, andamento, encerrados]) for (const r of lista as any[]) r.pedidos = porAt[r.id] ?? [];
  return {
    agora, dia, fila: espera, andamento, encerrados, alertas,
    config: { exigirTriagemEnfermagem: cfg.exigirTriagemEnfermagem, intercalar: cfg.intercalar, esperaMaxMin: cfg.esperaMaxMin },
    usuario: ctx.usuario,
  };
}

async function atendimentoDetalhe(ctx: Ctx) {
  const reg = await montarRegistro(String(ctx.dados?.id), ctx.cfg);
  const hist = await historicoPaciente(reg.atendimento.pacienteId, reg.atendimento.id);
  await auditar(ctx, "prontuario_visualizado", { pacienteId: reg.atendimento.pacienteId, atendimentoId: reg.atendimento.id });
  return { ...reg, historico: hist };
}

async function pacientesListar(ctx: Ctx) {
  const dia = hojeEm(ctx.cfg.fuso);
  const ps = await sql`select ${COLS_PACIENTE} from pacientes where teste order by "nomeCivil"`;
  const abertos = await sql`select "pacienteId", senha, status from atendimentos where dia = ${dia} and status in ${sql(STATUS_ABERTO)}`;
  const mapa = new Map(abertos.map((x: any) => [x.pacienteId, x]));
  return ps.map((p: any) => ({ ...pacientePublico(p, dia), resumo: p.perfilDemo?.resumo ?? "", aberto: mapa.get(p.id) ?? null, perguntas: perguntasAplicaveis(p.sexo, idadeEm(p.dataNascimento, dia)) }));
}

async function recepcaoAdicionar(ctx: Ctx) {
  const d = ctx.dados ?? {};
  const p = (await sql`select ${COLS_PACIENTE} from pacientes where id = ${String(d.pacienteId)} and teste`)[0];
  exigir(p, "Paciente fictício não encontrado.");
  const dia = hojeEm(ctx.cfg.fuso);
  const aberto = await sql`select senha from atendimentos where "pacienteId" = ${p.id} and dia = ${dia} and status in ${sql(STATUS_ABERTO)} limit 1`;
  exigir(!aberto.length, `Paciente já está na fila com a senha ${aberto[0]?.senha}.`, 409);
  const id = await criarAtendimento(ctx, {
    paciente: p, origem: "recepcao", totemId: null, consentimento: d.consentimento !== false,
    questionario: { motivo: d.motivo ?? "outro", motivoOutro: d.observacao ?? "", sintomas: d.sintomas ?? [], alarmes: {} },
    prefs: d.preferencias ?? {}, medicoes: {}, interrompido: false, semRisco: true,
  });
  await sql`update atendimentos set "identidadeConfirmada" = true where id = ${id}`;
  const reg = await montarRegistro(id, ctx.cfg);
  await auditar(ctx, "paciente_adicionado_recepcao", { pacienteId: p.id, atendimentoId: id, detalhe: { senha: reg.atendimento.senha } });
  return reg;
}

async function recepcaoConfirmarIdentidade(ctx: Ctx) {
  const a = await atendimentoPorId(ctx.dados?.id);
  await sql`update atendimentos set "identidadeConfirmada" = true, "atualizadoEm" = now() where id = ${a.id}`;
  await auditar(ctx, "identidade_confirmada", { pacienteId: a.pacienteId, atendimentoId: a.id });
  return { ok: true };
}

async function recepcaoConfirmarSelo(ctx: Ctx) {
  const d = ctx.dados ?? {};
  const a = await atendimentoPorId(d.id);
  const selos = (a.selos ?? []).map((s: any) => s.codigo === d.codigo ? { ...s, confirmado: !!d.confirmado, confirmadoPor: ctx.usuario!.nome } : s);
  exigir(selos.some((s: any) => s.codigo === d.codigo), "Selo não encontrado neste atendimento.");
  const nivel = nivelPreferencia(selos, ctx.cfg);
  await sql`update atendimentos set selos = ${sql.json(selos)}, "nivelPreferencia" = ${nivel}, "atualizadoEm" = now() where id = ${a.id}`;
  await auditar(ctx, d.confirmado ? "selo_confirmado" : "selo_recusado", { pacienteId: a.pacienteId, atendimentoId: a.id, detalhe: { selo: d.codigo, nivel } });
  return { selos, nivel };
}

async function naoCompareceu(ctx: Ctx) {
  const a = await atendimentoPorId(ctx.dados?.id);
  exigir(a.chamadas >= 3, `Só é possível marcar "não compareceu" depois de 3 chamadas (feitas: ${a.chamadas}).`);
  exigir(["chamado", "aguardando_medico", "aguardando_triagem"].includes(a.status), "Atendimento não está aguardando.");
  await sql`update atendimentos set status = 'nao_compareceu', "fimEm" = now(), "atualizadoEm" = now() where id = ${a.id}`;
  await auditar(ctx, "nao_compareceu", { pacienteId: a.pacienteId, atendimentoId: a.id, detalhe: { chamadas: a.chamadas } });
  return { ok: true };
}

async function alertaResolver(ctx: Ctx) {
  const r = await sql`update alertas set "resolvidoEm" = now(), "resolvidoPor" = ${ctx.usuario!.nome} where id = ${String(ctx.dados?.id)} and "resolvidoEm" is null returning mensagem`;
  exigir(r.length, "Alerta já resolvido.");
  await auditar(ctx, "alerta_resolvido", { detalhe: { mensagem: r[0].mensagem } });
  return { ok: true };
}

async function enfermagemClassificar(ctx: Ctx) {
  const d = ctx.dados ?? {};
  const a = await atendimentoPorId(d.id);
  exigir(CORES.includes(d.cor), "Cor inválida.");
  exigir(STATUS_ABERTO.includes(a.status), "Atendimento encerrado não pode ser reclassificado.");
  const anterior = a.corFinal ?? a.corSugerida;
  const muda = d.cor !== anterior;
  const just = String(d.justificativa ?? "").trim();
  exigir(!muda || just.length >= 10, "Justificativa obrigatória (mínimo 10 caracteres) para reclassificar o risco.");
  const novoStatus = a.status === "aguardando_triagem" ? "aguardando_medico" : a.status;
  await sql`update atendimentos set "corFinal" = ${d.cor}, "corConfirmadaPor" = ${ctx.usuario!.nome}, "corConfirmadaEm" = now(),
            "corJustificativa" = ${muda ? just : (just || null)}, status = ${novoStatus}, "atualizadoEm" = now() where id = ${a.id}`;
  await auditar(ctx, muda ? "risco_reclassificado" : "risco_confirmado", {
    pacienteId: a.pacienteId, atendimentoId: a.id, detalhe: { de: anterior, para: d.cor, sugerida: a.corSugerida, justificativa: just || null },
  });
  return { cor: d.cor, status: novoStatus };
}

async function enfermagemRepetirSinais(ctx: Ctx) {
  const d = ctx.dados ?? {};
  const a = await atendimentoPorId(d.id);
  const par = String(d.parametro);
  exigir(["pa", "temperatura", "spo2", "fr", "fc", "peso"].includes(par), "Parâmetro não pode ser repetido aqui.");
  const m = medir(par, "normal", null, d.valor, ctx.cfg);
  await sql`insert into observacoes ("atendimentoId", "pacienteId", parametro, codigo, valor, valor2, "valorTexto", unidade, status, origem, "registradoPor")
            values (${a.id}, ${a.pacienteId}, ${par}, ${m.codigo}, ${m.valor}, ${m.valor2 ?? null}, ${m.texto}, ${m.unidade}, ${m.status}, 'enfermagem', ${ctx.usuario!.nome})`;
  // sugestão recalculada com a medição mais recente de cada parâmetro (não aplica sozinha)
  const obs = await sql`select distinct on (parametro) parametro, valor, valor2, "valorTexto" as texto, status, dados
                        from observacoes where "atendimentoId" = ${a.id} order by parametro, "registradoEm" desc`;
  const med: any = {};
  for (const o of obs) med[o.parametro] = { ...o };
  const gest = ["sim", true].includes(a.questionario?.preferencias?.gestante);
  const sug = classificarRisco(a.questionario, med, a.idade, gest, ctx.cfg);
  await auditar(ctx, "sinais_repetidos", { pacienteId: a.pacienteId, atendimentoId: a.id, detalhe: { parametro: par, valor: m.texto, status: m.status } });
  return { medicao: m, sugestao: sug };
}

async function medicoChamarProximo(ctx: Ctx) {
  const u = ctx.usuario!;
  const cfg = ctx.cfg;
  const dia = hojeEm(cfg.fuso);
  const atual = await sql`select senha from atendimentos where "medicoId" = ${u.id} and dia = ${dia} and status in ('chamado','em_atendimento') limit 1`;
  exigir(!atual.length, `Finalize ou registre o não comparecimento da senha ${atual[0]?.senha} antes de chamar o próximo.`, 409);
  const fila = await sql`select id, "chegadaEm", "corSugerida", "corFinal", "nivelPreferencia", status from atendimentos
                         where dia = ${dia} and status in ${sql(STATUS_ESPERA)}`;
  const ord = ordenarFila(fila, cfg, new Date()).filter((x) => elegivelMedico(x, cfg));
  exigir(ord.length, cfg.exigirTriagemEnfermagem
    ? "Nenhum paciente pronto para o médico. (A enfermagem precisa confirmar a classificação de risco.)"
    : "Fila vazia.", 404);
  const consult = u.consultorio ?? "1";
  for (const cand of ord) {
    const r = await sql`update atendimentos set status = 'chamado', "medicoId" = ${u.id}, "medicoNome" = ${u.nome}, consultorio = ${consult},
                        chamadas = chamadas + 1, "chamadoEm" = coalesce("chamadoEm", now()), "ultimaChamadaEm" = now(), "atualizadoEm" = now()
                        where id = ${cand.id} and status in ${sql(STATUS_ESPERA)} returning id, "pacienteId", senha`;
    if (r.length) {
      await auditar(ctx, "paciente_chamado", { pacienteId: r[0].pacienteId, atendimentoId: r[0].id, detalhe: { senha: r[0].senha, consultorio: consult, posicao: cand.posicao, motivo: cand.motivoPosicao } });
      const reg = await montarRegistro(r[0].id, cfg);
      const hist = await historicoPaciente(r[0].pacienteId, r[0].id);
      await auditar(ctx, "prontuario_visualizado", { pacienteId: r[0].pacienteId, atendimentoId: r[0].id });
      return { ...reg, historico: hist };
    }
  }
  throw new ErroApi("Outro profissional chamou o paciente ao mesmo tempo. Tente de novo.", 409);
}

async function medicoChamarNovamente(ctx: Ctx) {
  const a = await atendimentoPorId(ctx.dados?.id);
  exigir(a.status === "chamado", "Só é possível rechamar quem está com status Chamado.");
  const r = await sql`update atendimentos set chamadas = chamadas + 1, "ultimaChamadaEm" = now(), "atualizadoEm" = now()
                      where id = ${a.id} returning chamadas`;
  await auditar(ctx, "paciente_rechamado", { pacienteId: a.pacienteId, atendimentoId: a.id, detalhe: { chamadas: r[0].chamadas } });
  return { chamadas: r[0].chamadas };
}

async function medicoIniciar(ctx: Ctx) {
  const a = await atendimentoPorId(ctx.dados?.id);
  exigir(a.status === "chamado", "O paciente precisa estar com status Chamado.");
  await sql`update atendimentos set status = 'em_atendimento', "inicioEm" = now(), "medicoId" = ${ctx.usuario!.id}, "medicoNome" = ${ctx.usuario!.nome}, "atualizadoEm" = now() where id = ${a.id}`;
  await auditar(ctx, "atendimento_iniciado", { pacienteId: a.pacienteId, atendimentoId: a.id });
  return { ok: true };
}

async function medicoFinalizar(ctx: Ctx) {
  const d = ctx.dados ?? {};
  const a = await atendimentoPorId(d.id);
  exigir(["chamado", "em_atendimento"].includes(a.status), "Atendimento não está em curso.");
  const c = d.consulta ?? {};
  exigir(String(c.avaliacao ?? "").trim() || (c.cid ?? []).length, "Preencha ao menos a Avaliação (A) ou um CID-10.");
  const prescricao = normalizarPrescricao(c.prescricao);
  // Segurança: cruza a prescrição com as alergias declaradas no totem
  const conflitos = conflitosAlergia(a.questionario, prescricao);
  if (conflitos.length && !d.confirmarAlergia) {
    throw new ErroApi("ALERGIA: " + conflitos.map((x) => `${x.medicamento} × alergia a ${x.alergia}`).join("; ") +
      ". Revise a prescrição ou confirme que deseja manter.", 409);
  }
  await finalizarAtendimento(ctx, a, { ...c, prescricao }, ctx.usuario!.id, ctx.usuario!.nome);
  if (conflitos.length) await auditar(ctx, "alerta_alergia_mantido", { pacienteId: a.pacienteId, atendimentoId: a.id, detalhe: { conflitos } });
  const r = (await sql`select "envioStatus" from atendimentos where id = ${a.id}`)[0];
  const ped = await sql`select tipo, status, local from pedidos where "atendimentoId" = ${a.id} order by tipo`;
  return { ok: true, envioStatus: r.envioStatus, pedidos: ped };
}

// Normaliza as linhas de prescrição vindas do médico
function normalizarPrescricao(lista: any): any[] {
  return (Array.isArray(lista) ? lista : []).filter((x: any) => String(x?.medicamento ?? "").trim()).map((x: any) => ({
    medicamento: String(x.medicamento).trim().slice(0, 120),
    via: CATALOGOS.vias.includes(x.via) ? x.via : "VO",
    posologia: String(x.posologia ?? "").trim().slice(0, 160),
    quantidade: String(x.quantidade ?? "").trim().slice(0, 60),
    destino: x.destino === "farmacia" ? "farmacia" : "unidade",
  }));
}

const ALERGIA_MEDICAMENTO: Record<string, string[]> = {
  dipirona: ["dipirona", "metamizol"],
  penicilina: ["amoxicilina", "penicilina", "ampicilina", "benzetacilina", "cefalexina"],
  aines: ["ibuprofeno", "cetoprofeno", "diclofenaco", "nimesulida", "naproxeno", "aas", "ácido acetilsalicílico"],
  iodo: ["contraste", "iodo", "povidona"],
  latex: [],
};
const NOME_ALERGIA: Record<string, string> = { dipirona: "dipirona", penicilina: "penicilina", aines: "anti-inflamatórios", iodo: "iodo/contraste", latex: "látex" };
function conflitosAlergia(questionario: any, prescricao: any[]) {
  const alergias: string[] = questionario?.alergias ?? [];
  const out: { medicamento: string; alergia: string }[] = [];
  for (const al of alergias) for (const item of prescricao) {
    const nome = item.medicamento.toLowerCase();
    if ((ALERGIA_MEDICAMENTO[al] ?? []).some((k) => nome.includes(k))) out.push({ medicamento: item.medicamento, alergia: NOME_ALERGIA[al] ?? al });
  }
  return out;
}

// Encerra a consulta e gera os pedidos de medicação/farmácia (usado pelo médico e pela demonstração)
async function finalizarAtendimento(ctx: Ctx, a: any, c: any, medicoId: string | null, medicoNome: string) {
  const cidValidos = new Map(CATALOGOS.cid10);
  const cid = (c.cid ?? []).filter((x: string) => cidValidos.has(x)).map((x: string) => ({ codigo: x, descricao: cidValidos.get(x) }));
  const prescricao = normalizarPrescricao(c.prescricao);
  const consulta = {
    subjetivo: String(c.subjetivo ?? ""), objetivo: String(c.objetivo ?? ""), avaliacao: String(c.avaliacao ?? ""), plano: String(c.plano ?? ""),
    cid, conduta: String(c.conduta ?? ""), prescricao, encaminhamento: String(c.encaminhamento ?? ""),
    medico: medicoNome, consultorio: a.consultorio, simulada: true, finalizadaEm: new Date().toISOString(),
  };
  let envio = a.envioStatus;
  if (a.consentimento && envio !== "enviado") envio = statusEnvioInicial(true, ctx.cfg);
  const unidade = prescricao.filter((x) => x.destino === "unidade");
  const farmacia = prescricao.filter((x) => x.destino === "farmacia");
  const cor = a.corFinal ?? a.corSugerida;
  await sql.begin(async (tx: any) => {
    await tx`update atendimentos set status = 'finalizado', consulta = ${tx.json(consulta)}, "fimEm" = now(),
             "inicioEm" = coalesce("inicioEm", now()), "medicoId" = coalesce("medicoId", ${medicoId}), "medicoNome" = coalesce("medicoNome", ${medicoNome}),
             "envioStatus" = ${envio}, "enviadoEm" = case when ${envio} = 'enviado' then coalesce("enviadoEm", now()) else "enviadoEm" end, "atualizadoEm" = now()
             where id = ${a.id}`;
    const novo = (tipo: string, itens: any[], status: string, local: string) => tx`insert into pedidos
        ("atendimentoId", "pacienteId", dia, tipo, status, itens, senha, "corRisco", "nivelPreferencia", "prescritorNome", local)
        values (${a.id}, ${a.pacienteId}, ${a.dia}, ${tipo}, ${status},
                ${tx.json(itens.map((x) => ({ ...x, situacao: "pendente" })))}, ${a.senha}, ${cor}, ${a.nivelPreferencia}, ${medicoNome}, ${local})`;
    if (unidade.length) await novo("administracao", unidade, "aguardando", ctx.cfg.localMedicacao);
    // Se houver medicação na unidade, a farmácia espera essa etapa terminar
    if (farmacia.length) await novo("farmacia", farmacia, unidade.length ? "aguardando_etapa" : "aguardando", ctx.cfg.localFarmacia);
  });
  await auditar(ctx, "consulta_finalizada", { pacienteId: a.pacienteId, atendimentoId: a.id, detalhe: { cid: cid.map((x: any) => x.codigo), envio, medicacaoNaUnidade: unidade.length, farmacia: farmacia.length } });
  if (unidade.length || farmacia.length) {
    await auditar(ctx, "pedidos_gerados", { pacienteId: a.pacienteId, atendimentoId: a.id, detalhe: { administracao: unidade.map((x) => x.medicamento), farmacia: farmacia.map((x) => x.medicamento) } });
  }
}

// =====================================================================
// AÇÕES — SALA DE MEDICAÇÃO E FARMÁCIA (filas de pedidos)
// =====================================================================
const STATUS_PEDIDO_ESPERA = ["aguardando"];
function tipoDoPerfil(perfil: string, pedido?: string): string {
  if (perfil === "enfermagem") return "administracao";
  if (perfil === "farmacia") return "farmacia";
  return pedido ?? "administracao"; // admin pode tudo
}
function exigirTipo(ctx: Ctx, tipo: string) {
  const p = ctx.usuario!.perfil;
  exigir(p === "admin" || tipoDoPerfil(p) === tipo, tipo === "farmacia" ? "Somente a farmácia atende este pedido." : "Somente a enfermagem administra medicação na unidade.", 403);
}
async function pedidoPorId(id: any) {
  exigir(/^[0-9a-f-]{36}$/i.test(String(id)), "Pedido inválido.");
  const r = await sql`select * from pedidos where id = ${id}`;
  exigir(r.length, "Pedido não encontrado.", 404);
  return { ...r[0], dia: isoData(r[0].dia) } as any;
}

async function pedidosListar(ctx: Ctx) {
  const cfg = ctx.cfg;
  const tipo = ctx.usuario!.perfil === "gestor" || ctx.usuario!.perfil === "admin" ? (ctx.dados?.tipo === "farmacia" ? "farmacia" : "administracao") : tipoDoPerfil(ctx.usuario!.perfil);
  const dia = hojeEm(cfg.fuso);
  const rows = await sql`select d.*, d.dia::text as dia, p."nomeCivil", p."nomeSocial", a.idade, a.selos, a.questionario->'alergias' as alergias,
                                a."chegadaEm" as "chegadaUnidade"
                         from pedidos d join pacientes p on p.id = d."pacienteId" join atendimentos a on a.id = d."atendimentoId"
                         where d.dia = ${dia} and d.tipo = ${tipo} order by d."criadoEm"`;
  const base = rows.map((r: any) => ({
    ...r, nome: r.nomeSocial || r.nomeCivil, chegadaEm: r.criadoEm, corSugerida: r.corRisco, corFinal: null,
    horaPedido: horaEm(cfg.fuso, r.criadoEm), alergias: r.alergias ?? [],
  }));
  const espera = ordenarFila(base.filter((r: any) => STATUS_PEDIDO_ESPERA.includes(r.status)), cfg, new Date())
    .map((r: any) => ({ ...r, motivoPosicao: r.motivoPosicao.replace("chegou", "pedido às") }));
  const etapa = base.filter((r: any) => r.status === "aguardando_etapa");
  const andamento = base.filter((r: any) => ["chamado", "em_andamento"].includes(r.status));
  const encerrados = base.filter((r: any) => ["concluido", "nao_compareceu", "cancelado"].includes(r.status)).reverse().slice(0, 40);
  return { tipo, local: tipo === "farmacia" ? cfg.localFarmacia : cfg.localMedicacao, fila: espera, aguardandoEtapa: etapa, andamento, encerrados };
}

async function pedidoDetalhe(ctx: Ctx) {
  const ped = await pedidoPorId(ctx.dados?.id);
  exigirTipo(ctx, ped.tipo);
  const reg = await montarRegistro(ped.atendimentoId, ctx.cfg);
  await auditar(ctx, "prontuario_visualizado", { pacienteId: ped.pacienteId, atendimentoId: ped.atendimentoId, detalhe: { pedido: ped.tipo } });
  return { pedido: ped, registro: reg };
}

async function pedidoChamar(ctx: Ctx) {
  const d = ctx.dados ?? {};
  const cfg = ctx.cfg;
  const u = ctx.usuario!;
  let alvo: any;
  if (d.id) {
    alvo = await pedidoPorId(d.id);
    exigirTipo(ctx, alvo.tipo);
    exigir(alvo.status === "aguardando", "Este pedido não está aguardando.");
  } else {
    const tipo = tipoDoPerfil(u.perfil, d.tipo);
    const dia = hojeEm(cfg.fuso);
    const fila = await sql`select id, "criadoEm" as "chegadaEm", "corRisco" as "corSugerida", "nivelPreferencia", status from pedidos
                           where dia = ${dia} and tipo = ${tipo} and status = 'aguardando'`;
    const ord = ordenarFila(fila.map((x: any) => ({ ...x, corFinal: null })), cfg, new Date());
    exigir(ord.length, tipo === "farmacia" ? "Nenhum paciente aguardando na farmácia." : "Nenhum paciente aguardando medicação.", 404);
    alvo = await pedidoPorId(ord[0].id);
  }
  const r = await sql`update pedidos set status = 'chamado', chamadas = chamadas + 1, "chamadoEm" = coalesce("chamadoEm", now()),
                      "ultimaChamadaEm" = now(), "responsavelId" = ${u.id}, "responsavelNome" = ${u.nome}, "atualizadoEm" = now()
                      where id = ${alvo.id} and status = 'aguardando' returning id`;
  exigir(r.length, "Outro profissional chamou este paciente ao mesmo tempo.", 409);
  await auditar(ctx, alvo.tipo === "farmacia" ? "farmacia_chamado" : "medicacao_chamado", { pacienteId: alvo.pacienteId, atendimentoId: alvo.atendimentoId, detalhe: { senha: alvo.senha, local: alvo.local } });
  return await pedidoDetalhe({ ...ctx, dados: { id: alvo.id } });
}

async function pedidoRechamar(ctx: Ctx) {
  const ped = await pedidoPorId(ctx.dados?.id);
  exigirTipo(ctx, ped.tipo);
  exigir(ped.status === "chamado", "Só é possível rechamar quem está com status Chamado.");
  const r = await sql`update pedidos set chamadas = chamadas + 1, "ultimaChamadaEm" = now(), "atualizadoEm" = now() where id = ${ped.id} returning chamadas`;
  await auditar(ctx, "pedido_rechamado", { pacienteId: ped.pacienteId, atendimentoId: ped.atendimentoId, detalhe: { tipo: ped.tipo, chamadas: r[0].chamadas } });
  return { chamadas: r[0].chamadas };
}

async function pedidoIniciar(ctx: Ctx) {
  const ped = await pedidoPorId(ctx.dados?.id);
  exigirTipo(ctx, ped.tipo);
  exigir(ped.status === "chamado", "Chame o paciente antes de iniciar.");
  await sql`update pedidos set status = 'em_andamento', "inicioEm" = now(), "responsavelId" = ${ctx.usuario!.id}, "responsavelNome" = ${ctx.usuario!.nome}, "atualizadoEm" = now() where id = ${ped.id}`;
  await auditar(ctx, ped.tipo === "farmacia" ? "dispensacao_iniciada" : "medicacao_iniciada", { pacienteId: ped.pacienteId, atendimentoId: ped.atendimentoId });
  return { ok: true };
}

async function pedidoConcluir(ctx: Ctx) {
  const d = ctx.dados ?? {};
  const ped = await pedidoPorId(d.id);
  exigirTipo(ctx, ped.tipo);
  exigir(["chamado", "em_andamento"].includes(ped.status), "O pedido precisa estar em atendimento.");
  const marcas: any[] = Array.isArray(d.itens) ? d.itens : [];
  const agora = new Date().toISOString();
  const okSit = ped.tipo === "farmacia" ? ["dispensado", "indisponivel"] : ["administrado", "nao_administrado"];
  const itens = (ped.itens ?? []).map((it: any, i: number) => {
    const m = marcas.find((x) => Number(x.indice) === i) ?? {};
    const situacao = okSit.includes(m.situacao) ? m.situacao : "";
    exigir(situacao, `Marque a situação do item ${i + 1}: ${it.medicamento}.`);
    if (situacao === "nao_administrado" || situacao === "indisponivel") exigir(String(m.obs ?? "").trim().length >= 5, `Informe o motivo para o item ${i + 1} (${it.medicamento}).`);
    return { ...it, situacao, lote: String(m.lote ?? "").slice(0, 40), validade: String(m.validade ?? "").slice(0, 20), quantidadeEntregue: String(m.quantidadeEntregue ?? "").slice(0, 40),
      obs: String(m.obs ?? "").slice(0, 300), horario: agora, responsavel: ctx.usuario!.nome };
  });
  await sql.begin(async (tx: any) => {
    await tx`update pedidos set status = 'concluido', itens = ${tx.json(itens)}, observacao = ${String(d.observacao ?? "").slice(0, 400) || null},
             "concluidoEm" = now(), "inicioEm" = coalesce("inicioEm", now()), "responsavelId" = ${ctx.usuario!.id}, "responsavelNome" = ${ctx.usuario!.nome}, "atualizadoEm" = now()
             where id = ${ped.id}`;
    if (ped.tipo === "administracao") {
      await tx`update pedidos set status = 'aguardando', "criadoEm" = now(), "atualizadoEm" = now()
               where "atendimentoId" = ${ped.atendimentoId} and tipo = 'farmacia' and status = 'aguardando_etapa'`;
    }
  });
  await auditar(ctx, ped.tipo === "farmacia" ? "dispensacao_concluida" : "medicacao_administrada", {
    pacienteId: ped.pacienteId, atendimentoId: ped.atendimentoId, detalhe: { itens: itens.map((x: any) => `${x.medicamento}: ${x.situacao}`) },
  });
  return { ok: true };
}

async function pedidoNaoCompareceu(ctx: Ctx) {
  const ped = await pedidoPorId(ctx.dados?.id);
  exigirTipo(ctx, ped.tipo);
  exigir(ped.chamadas >= 3, `Só é possível marcar "não compareceu" depois de 3 chamadas (feitas: ${ped.chamadas}).`);
  exigir(["chamado", "aguardando"].includes(ped.status), "Pedido não está aguardando.");
  await sql.begin(async (tx: any) => {
    await tx`update pedidos set status = 'nao_compareceu', "concluidoEm" = now(), "atualizadoEm" = now() where id = ${ped.id}`;
    if (ped.tipo === "administracao") {
      await tx`update pedidos set status = 'aguardando', "criadoEm" = now() where "atendimentoId" = ${ped.atendimentoId} and tipo = 'farmacia' and status = 'aguardando_etapa'`;
    }
  });
  await auditar(ctx, "pedido_nao_compareceu", { pacienteId: ped.pacienteId, atendimentoId: ped.atendimentoId, detalhe: { tipo: ped.tipo } });
  return { ok: true };
}

// =====================================================================
// AÇÕES — GESTOR
// =====================================================================
async function gestorDashboard(ctx: Ctx) {
  const cfg = ctx.cfg;
  const dia = String(ctx.dados?.dia ?? hojeEm(cfg.fuso));
  const rows = await sql`select id, "chegadaEm", "chamadoEm", "fimEm", status, "corSugerida", "corFinal", "nivelPreferencia", "totemId", origem
                         from atendimentos where dia = ${dia} and origem <> 'historico'`;
  const porCor: Record<string, { n: number; soma: number; atendidos: number }> = {};
  for (const c of CORES) porCor[c] = { n: 0, soma: 0, atendidos: 0 };
  const porHora: Record<string, number> = {};
  let prioritarios = 0, naoComp = 0, encerrados = 0;
  for (const r of rows) {
    const cor = corEfetiva(r) ?? "verde";
    porCor[cor].n++;
    if (r.chamadoEm) {
      porCor[cor].atendidos++;
      porCor[cor].soma += (new Date(r.chamadoEm).getTime() - new Date(r.chegadaEm).getTime()) / 60000;
    }
    const h = horaEm(cfg.fuso, r.chegadaEm).slice(0, 2);
    porHora[h] = (porHora[h] ?? 0) + 1;
    if (r.nivelPreferencia !== "D") prioritarios++;
    if (r.status === "nao_compareceu") naoComp++;
    if (["finalizado", "nao_compareceu"].includes(r.status)) encerrados++;
  }
  const totens = await sql`select id, nome, "ultimoSinal", ("ultimoSinal" > now() - interval '3 minutes') as ativo from totens order by id`;
  const pedRows = await sql`select tipo, status, "criadoEm", "chamadoEm" from pedidos where dia = ${dia}`;
  const resumoPedidos = ["administracao", "farmacia"].map((tipo) => {
    const l = pedRows.filter((x: any) => x.tipo === tipo);
    const chamados = l.filter((x: any) => x.chamadoEm);
    const media = chamados.length ? Math.round(chamados.reduce((s2: number, x: any) => s2 + (new Date(x.chamadoEm).getTime() - new Date(x.criadoEm).getTime()) / 60000, 0) / chamados.length) : null;
    return { tipo, total: l.length, aguardando: l.filter((x: any) => ["aguardando", "aguardando_etapa"].includes(x.status)).length,
      concluidos: l.filter((x: any) => x.status === "concluido").length, esperaMediaMin: media };
  });
  // mapa de calor anonimizado: sintomas x últimos 7 dias
  const sete = await sql`select dia::text as dia, questionario->'sintomas' as sintomas from atendimentos
                         where dia > (${dia}::date - 7) and dia <= ${dia}::date`;
  const dias: string[] = [];
  for (let i = 6; i >= 0; i--) {
    const dt = new Date(dia + "T12:00:00Z");
    dt.setUTCDate(dt.getUTCDate() - i);
    dias.push(dt.toISOString().slice(0, 10));
  }
  const calor: Record<string, Record<string, number>> = {};
  for (const s of CATALOGOS.sintomas) calor[s] = Object.fromEntries(dias.map((d) => [d, 0]));
  for (const r of sete) for (const s of (r.sintomas ?? [])) if (calor[s] && r.dia in calor[s]) calor[s][r.dia]++;
  const horas: string[] = [];
  for (let h = 6; h <= 20; h++) horas.push(String(h).padStart(2, "0"));
  return {
    dia,
    total: rows.length,
    tempoMedioPorCor: CORES.map((c) => ({ cor: c, pacientes: porCor[c].n, atendidos: porCor[c].atendidos, mediaMin: porCor[c].atendidos ? Math.round(porCor[c].soma / porCor[c].atendidos) : null })),
    volumePorHora: horas.map((h) => ({ hora: h + "h", total: porHora[h] ?? 0 })),
    pctPrioritarios: rows.length ? Math.round((prioritarios / rows.length) * 100) : 0,
    taxaNaoComparecimento: encerrados ? Math.round((naoComp / encerrados) * 100) : 0,
    naoCompareceram: naoComp,
    totens,
    pedidos: resumoPedidos,
    totensAtivos: totens.filter((t: any) => t.ativo).length,
    calor: { dias, sintomas: CATALOGOS.sintomas, valores: calor, aviso: "Dados anonimizados e agregados (uso epidemiológico simulado)." },
  };
}

async function gestorAuditoria(ctx: Ctx) {
  const d = ctx.dados ?? {};
  const lim = Math.min(500, Number(d.limite) || 200);
  const acao = d.acao ? String(d.acao) : null;
  const r = await sql`select a."criadoEm", a."usuarioNome", a.perfil, a.acao, a."pacienteId", a."atendimentoId", a.detalhe,
                             p."nomeCivil", p."nomeSocial", t.senha
                      from auditoria a left join pacientes p on p.id = a."pacienteId" left join atendimentos t on t.id = a."atendimentoId"
                      ${acao ? sql`where a.acao = ${acao}` : sql``}
                      order by a."criadoEm" desc limit ${lim}`;
  const acoes = await sql`select acao, count(*)::int as n from auditoria group by acao order by acao`;
  return { eventos: r, acoes };
}

// =====================================================================
// AÇÕES — ADMIN
// =====================================================================
async function adminConfigObter(ctx: Ctx) {
  return { config: ctx.cfg, padrao: CONFIG_PADRAO };
}

async function adminConfigSalvar(ctx: Ctx) {
  const novo = ctx.dados?.config;
  exigir(novo && typeof novo === "object", "Configuração inválida.");
  const m = mesclar(CONFIG_PADRAO, novo) as Config;
  exigir([30, 35, 40].includes(Number(m.imcCorte)), "Corte de IMC deve ser 30, 35 ou 40.");
  exigir(Number(m.criancaColoIdadeMax) >= 0 && Number(m.criancaColoIdadeMax) <= 12, "Idade da criança de colo entre 0 e 12 anos.");
  exigir(["senha", "primeiroNome"].includes(m.painelExibicao), "Exibição do painel inválida.");
  exigir(Number(m.falhaEnvioPct) >= 0 && Number(m.falhaEnvioPct) <= 100, "Falha de envio entre 0 e 100 %.");
  exigir(Number(m.inatividadeSeg) >= 20, "Inatividade mínima de 20 segundos.");
  await sql`insert into config (chave, valor, "atualizadoEm") values ('geral', ${sql.json(m)}, now())
            on conflict (chave) do update set valor = excluded.valor, "atualizadoEm" = now()`;
  await auditar(ctx, "config_alterada", { detalhe: { chaves: Object.keys(novo) } });
  return { config: m };
}

async function pacienteAleatorioLivre(dia: string, excluir: string[] = []) {
  const r = await sql`select ${COLS_PACIENTE} from pacientes p where teste and not exists (
                        select 1 from atendimentos a where a."pacienteId" = p.id and a.dia = ${dia} and a.status in ${sql(STATUS_ABERTO)})`;
  const livres = r.filter((p: any) => !excluir.includes(p.id));
  return livres.length ? escolher(livres) : null;
}

// Simula a passagem completa de um paciente pelo totem, a partir do perfilDemo
async function simularChegada(ctx: Ctx, p: any, chegadaEm?: Date, variar = true) {
  const pd = p.perfilDemo ?? {};
  const cen = variar && Math.random() < 0.15 ? "aleatorio" : (pd.cenario ?? "normal");
  const med: any = {};
  for (const par of ["pa", "temperatura", "spo2", "fr", "fc"]) med[par] = medir(par, cen, pd, null, ctx.cfg);
  med.ecg = medir("ecg", cen, pd, null, ctx.cfg, { fc: med.fc.valor });
  med.altura = medir("altura", cen, pd, null, ctx.cfg);
  med.peso = medir("peso", cen, pd, null, ctx.cfg);
  const pr = pd.prefs ?? {};
  const prefs: any = {
    gestante: pr.gestante ? "sim" : "nao", gestanteSemanas: pr.gestante ? 32 : null, lactante: pr.lactante ? "sim" : "nao",
    criancaColo: pr.criancaColoIdade !== undefined ? "sim" : "nao", criancaColoIdade: pr.criancaColoIdade ?? null,
    deficiencia: pr.deficiencia ?? "nao", tea: pr.tea ? "sim" : "nao", mobilidade: pr.mobilidade ? "sim" : "nao",
    doador: pr.doadorDias !== undefined && pr.doadorDias <= ctx.cfg.doadorValidadeDias ? "sim" : "nao",
    acompanhante: pr.acompanhante ? "sim" : "nao",
  };
  const totens = await sql`select id from totens where ativo`;
  const totem = totens.length ? escolher(totens).id : "TOT-UBS01-01";
  await sql`update totens set "ultimoSinal" = now() where id = ${totem}`;
  const q = {
    motivo: pd.motivo ?? "sintomas_novos", sintomas: pd.sintomas ?? [], duracao: pd.duracao ?? "1_3_dias", dor: pd.dor ?? 0,
    preexistentes: pd.preexistentes ?? [], medicamentos: pd.medicamentos ?? [], alergias: pd.alergias ?? [], alarmes: pd.alarmes ?? {},
  };
  const medicoes = normalizarMedicoes(med, ctx.cfg);
  const id = await criarAtendimento(ctx, {
    paciente: p, origem: "simulacao", totemId: totem, consentimento: true, questionario: q, prefs, medicoes, interrompido: false, chegadaEm,
  });
  return id;
}

async function adminChegadaAleatoria(ctx: Ctx) {
  const dia = hojeEm(ctx.cfg.fuso);
  const p = ctx.dados?.pacienteId
    ? (await sql`select ${COLS_PACIENTE} from pacientes where id = ${String(ctx.dados.pacienteId)}`)[0]
    : await pacienteAleatorioLivre(dia);
  exigir(p, "Todos os pacientes de teste já estão na fila hoje. Use \"Resetar dia\".", 409);
  const pac = p as any;
  const id = await simularChegada(ctx, pac, undefined, !ctx.dados?.pacienteId);
  const reg = await montarRegistro(id, ctx.cfg);
  await auditar(ctx, "chegada_simulada", { pacienteId: pac.id, atendimentoId: id, detalhe: { senha: reg.atendimento.senha } });
  return { senha: reg.atendimento.senha, nome: reg.paciente.nomeExibicao, cor: reg.atendimento.corSugerida };
}

async function resetarDia(dia: string) {
  await sql`delete from atendimentos where dia = ${dia} and origem <> 'historico'`;
  await sql`delete from contadores_senha where dia = ${dia}`;
  await sql`update alertas set "resolvidoEm" = now(), "resolvidoPor" = 'reset' where "resolvidoEm" is null`;
}

async function adminResetarDia(ctx: Ctx) {
  const dia = hojeEm(ctx.cfg.fuso);
  await resetarDia(dia);
  await auditar(ctx, "dia_resetado", { detalhe: { dia } });
  return { ok: true, dia };
}

// Gera histórico (meses anteriores) para os gráficos e o mapa de calor
async function gerarHistorico(ctx: Ctx) {
  const ja = await sql`select count(*)::int as n from atendimentos where origem = 'historico'`;
  if (ja[0].n > 0) return 0;
  const ps = await sql`select ${COLS_PACIENTE} from pacientes where teste`;
  let n = 0;
  const cids: Record<string, string[]> = { hipertensao: ["I10"], diabetes: ["E11.9"], asma_dpoc: ["J45.9"] };
  for (const p of ps) {
    const pd = p.perfilDemo ?? {};
    const qtd = 3 + Math.floor(Math.random() * 3);
    for (let i = 0; i < qtd; i++) {
      const diasAtras = 20 + i * 35 + Math.floor(Math.random() * 15);
      const dt = new Date(Date.now() - diasAtras * 86400000);
      dt.setUTCHours(11 + Math.floor(Math.random() * 7), Math.floor(Math.random() * 60));
      const cen = pd.cenario === "taquicardia" ? "normal" : (pd.cenario ?? "normal");
      const med: any = {};
      for (const par of ["pa", "temperatura", "spo2", "fr", "fc"]) med[par] = medir(par, cen, pd, null, ctx.cfg);
      med.altura = medir("altura", cen, pd, null, ctx.cfg);
      med.peso = medir("peso", cen, { ...pd, peso: (pd.peso ?? 70) + (Math.random() - 0.5) * 4 }, null, ctx.cfg);
      const medicoes = normalizarMedicoes(med, ctx.cfg);
      const pre = (pd.preexistentes ?? []).find((x: string) => cids[x]);
      await criarAtendimento(ctx, {
        paciente: p, origem: "historico", totemId: "TOT-UBS01-01", consentimento: true, chegadaEm: dt, dia: hojeEm(ctx.cfg.fuso, dt),
        questionario: { motivo: "consulta_rotina", sintomas: i % 2 ? (pd.sintomas ?? []) : [], dor: 1, alarmes: {} },
        prefs: {}, medicoes, interrompido: false, statusFinal: "finalizado",
        consulta: {
          subjetivo: "Retorno de acompanhamento (registro simulado).", objetivo: "Sinais vitais aferidos no totem.",
          avaliacao: pre ? "Condição crônica em acompanhamento." : "Sem alterações relevantes.", plano: "Manter conduta. Retorno programado.",
          cid: pre ? cids[pre].map((c) => ({ codigo: c, descricao: new Map(CATALOGOS.cid10).get(c) })) : [{ codigo: "Z00.0", descricao: "Exame médico geral" }],
          conduta: "Orientações gerais.", prescricao: [], encaminhamento: "", medico: escolher(["Dra. Camila Torres", "Dr. André Lins"]), simulada: true,
        },
      });
      n++;
    }
    if ((pd.preexistentes ?? []).includes("diabetes")) {
      for (let k = 0; k < 10; k++) {
        const dt = new Date(Date.now() - (k * 9 + 2) * 86400000);
        const v = Math.round(aleat(105, 190));
        await sql`insert into observacoes ("pacienteId", parametro, codigo, valor, "valorTexto", unidade, status, origem, "registradoPor", "registradoEm")
                  values (${p.id}, 'glicemia', ${LOINC.glicemia}, ${v}, ${String(v)}, 'mg/dL', ${statusPorLimiar("glicemia", v, null, ctx.cfg)}, 'paciente', 'Informado pelo paciente', ${dt})`;
      }
    }
  }
  // movimento dos últimos 6 dias (alimenta o mapa de calor anonimizado)
  for (let d = 1; d <= 6; d++) {
    const qtd = 6 + Math.floor(Math.random() * 8);
    for (let k = 0; k < qtd; k++) {
      const p = escolher(ps);
      const dt = new Date(Date.now() - d * 86400000);
      dt.setUTCHours(10 + Math.floor(Math.random() * 10), Math.floor(Math.random() * 60));
      const sint = [...new Set([...(p.perfilDemo?.sintomas ?? []), ...(Math.random() < 0.4 ? [escolher(CATALOGOS.sintomas.slice(0, 6))] : [])])];
      await criarAtendimento(ctx, {
        paciente: p, origem: "historico", totemId: "TOT-UBS01-02", consentimento: true, chegadaEm: dt, dia: hojeEm(ctx.cfg.fuso, dt),
        questionario: { motivo: "sintomas_novos", sintomas: sint, dor: 2, alarmes: {} }, prefs: {}, medicoes: {}, interrompido: false,
        statusFinal: "finalizado", consulta: { avaliacao: "Atendimento simulado.", cid: [], medico: "Dra. Camila Torres", simulada: true },
      });
      n++;
    }
  }
  return n;
}

async function adminPopularDemo(ctx: Ctx) {
  const dia = hojeEm(ctx.cfg.fuso);
  await resetarDia(dia);
  const hist = await gerarHistorico(ctx);
  // Ordem de chegada pensada para demonstrar a regra da fila.
  // Gabriel (999.000.012-30) fica de fora para ser usado ao vivo no totem.
  const ordem = ["99900000188", "99900001311", "99900000935", "99900000340", "99900000269", "99900000420",
    "99900000692", "99900001583", "99900000773", "99900000854", "99900001079", "99900001150", "99900001664", "99900001745",
    "99900001400", "99900000501"];
  const agora = Date.now();
  let i = 0;
  for (const cpf of ordem) {
    const p = (await sql`select ${COLS_PACIENTE} from pacientes where cpf = ${cpf}`)[0];
    if (!p) continue;
    const chegada = new Date(agora - (ordem.length - i) * 3 * 60000);
    await simularChegada(ctx, p, chegada, false);
    i++;
  }
  // Dois pacientes já passaram pelo médico e seguem para medicação e farmácia
  const medico = (await sql`select id, nome from usuarios where login = 'medico1'`)[0] ?? { id: null, nome: "Dra. Camila Torres" };
  const prescritos: [string, any][] = [
    ["99900000269", { avaliacao: "Síndrome gripal com febre (simulado).", cid: ["R50.9", "J06.9"], prescricao: [
      { medicamento: "Dipirona 1 g/2 mL — ampola", via: "IV", posologia: "1 ampola agora, diluída", destino: "unidade" },
      { medicamento: "Paracetamol 750 mg — comprimido", via: "VO", posologia: "1 cp de 6/6 h se dor ou febre", quantidade: "20 comprimidos", destino: "farmacia" }] }],
    ["99900001745", { avaliacao: "Asma com broncoespasmo leve (simulado).", cid: ["J45.9"], prescricao: [
      { medicamento: "Salbutamol — nebulização", via: "Inalatória", posologia: "10 gotas em 3 mL de SF, agora", destino: "unidade" },
      { medicamento: "Prednisolona 20 mg — comprimido", via: "VO", posologia: "1 cp ao dia por 5 dias", quantidade: "5 comprimidos", destino: "farmacia" }] }],
  ];
  for (const [cpf, c] of prescritos) {
    const at = (await sql`select a.* from atendimentos a join pacientes p on p.id = a."pacienteId" where p.cpf = ${cpf} and a.dia = ${dia} and a.status in ${sql(STATUS_ESPERA)} limit 1`)[0];
    if (!at) continue;
    await sql`update atendimentos set status = 'chamado', consultorio = '1', chamadas = 1, "chamadoEm" = now() - interval '20 minutes',
              "ultimaChamadaEm" = now() - interval '20 minutes', "corFinal" = coalesce("corFinal", "corSugerida"), "corConfirmadaPor" = 'Enf. Sônia Paiva' where id = ${at.id}`;
    const a2 = normAtendimento((await sql`select * from atendimentos where id = ${at.id}`)[0]);
    await finalizarAtendimento(ctx, a2, c, medico.id, medico.nome);
  }
  await auditar(ctx, "demo_populada", { detalhe: { dia, chegadas: i, historico: hist } });
  return { chegadas: i, historico: hist };
}

async function adminListarAtendimentos(ctx: Ctx) {
  const dia = String(ctx.dados?.dia ?? hojeEm(ctx.cfg.fuso));
  const r = await sql`select a.id, a.senha, a.protocolo, a.status, a."chegadaEm", a."corSugerida", a."corFinal", p."nomeCivil", p."nomeSocial"
                      from atendimentos a join pacientes p on p.id = a."pacienteId" where a.dia = ${dia} order by a."chegadaEm"`;
  return r;
}

async function adminExportarFhir(ctx: Ctx) {
  const d = ctx.dados ?? {};
  let ids: string[];
  if (d.atendimentoId) ids = [String(d.atendimentoId)];
  else {
    const dia = String(d.dia ?? hojeEm(ctx.cfg.fuso));
    ids = (await sql`select id from atendimentos where dia = ${dia} order by "chegadaEm"`).map((x: any) => x.id);
  }
  await auditar(ctx, "fhir_exportado", { detalhe: { quantidade: ids.length } });
  return await bundleFhir(ids, ctx.cfg);
}

async function adminReenviar(ctx: Ctx) {
  await processarReenvios(ctx.cfg);
  const r = await sql`select count(*)::int as n from atendimentos where "envioStatus" = 'pendente'`;
  return { pendentes: r[0].n };
}

// =====================================================================
// FHIR R4 (Bundle "collection", códigos LOINC) — inspirado na RNDS, 100 % simulado
// =====================================================================
async function bundleFhir(ids: string[], cfg: Config) {
  const entries: any[] = [];
  const pacientesVistos = new Set<string>();
  const statusEnc: Record<string, string> = {
    aguardando_triagem: "arrived", aguardando_medico: "triaged", chamado: "triaged", em_atendimento: "in-progress",
    finalizado: "finished", nao_compareceu: "cancelled", cancelado: "cancelled",
  };
  const tag = { tag: [{ system: "urn:simulador", code: "SIMULACAO", display: "Dados fictícios" }] };
  for (const id of ids) {
    const reg = await montarRegistro(id, cfg);
    const a = reg.atendimento, p = reg.paciente;
    const refP = `Patient/${p.id}`, refE = `Encounter/${a.id}`;
    if (!pacientesVistos.has(p.id)) {
      pacientesVistos.add(p.id);
      const nomes: any[] = [{ use: "official", text: p.nomeCivil }];
      if (p.nomeSocial) nomes.push({ use: "usual", text: p.nomeSocial });
      entries.push({ fullUrl: `urn:uuid:${p.id}`, resource: {
        resourceType: "Patient", id: p.id, meta: tag,
        identifier: [{ system: "urn:simulador:cpf", value: soDigitos(p.cpf) }, { system: "urn:simulador:cns", value: p.cns }],
        name: nomes, gender: p.sexo === "F" ? "female" : p.sexo === "M" ? "male" : "unknown", birthDate: p.dataNascimento,
        address: [{ city: p.municipio }],
      } });
    }
    entries.push({ fullUrl: `urn:uuid:${a.id}`, resource: {
      resourceType: "Encounter", id: a.id, meta: tag, status: statusEnc[a.status] ?? "unknown",
      identifier: [{ system: "urn:simulador:protocolo", value: a.protocolo }, { system: "urn:simulador:senha", value: a.senha }],
      class: { system: "http://terminology.hl7.org/CodeSystem/v3-ActCode", code: "AMB", display: "ambulatory" },
      priority: { text: a.cor ? NOME_COR[a.cor] : "Sem classificação" }, subject: { reference: refP },
      period: { start: a.chegadaEm, end: a.fimEm ?? undefined }, serviceProvider: { display: cfg.unidade },
      location: a.totemId ? [{ location: { display: a.totemId } }] : undefined,
    } });
    for (const o of reg.observacoes) {
      const base: any = {
        resourceType: "Observation", id: o.id, meta: tag, status: "final",
        category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: o.parametro === "ecg" ? "procedure" : "vital-signs" }] }],
        subject: { reference: refP }, encounter: { reference: refE }, effectiveDateTime: o.registradoEm,
        interpretation: [{ text: o.status }],
        performer: [{ display: o.origem === "totem" ? `Totem ${a.totemId ?? ""}`.trim() : (o.registradoPor ?? o.origem) }],
      };
      if (o.parametro === "pa") {
        base.code = { coding: [{ system: "http://loinc.org", code: "85354-9", display: "Blood pressure panel" }] };
        base.component = [
          { code: { coding: [{ system: "http://loinc.org", code: "8480-6", display: "Systolic blood pressure" }] }, valueQuantity: { value: o.valor, unit: "mmHg", system: "http://unitsofmeasure.org", code: "mm[Hg]" } },
          { code: { coding: [{ system: "http://loinc.org", code: "8462-4", display: "Diastolic blood pressure" }] }, valueQuantity: { value: o.valor2, unit: "mmHg", system: "http://unitsofmeasure.org", code: "mm[Hg]" } },
        ];
      } else if (o.parametro === "ecg") {
        base.code = { coding: [{ system: "http://loinc.org", code: "11524-6", display: "EKG study" }] };
        base.valueString = o.valorTexto + " — interpretação automática simulada, requer laudo médico";
        base.component = [{
          code: { text: "Derivação DII" },
          valueSampledData: { origin: { value: 0, unit: "mV" }, period: 10, dimensions: 1, data: (o.dados?.amostras ?? []).join(" ") },
        }];
      } else {
        const ucum: Record<string, string> = { temperatura: "Cel", spo2: "%", fr: "/min", fc: "/min", altura: "m", peso: "kg", imc: "kg/m2", glicemia: "mg/dL" };
        base.code = { coding: [{ system: "http://loinc.org", code: LOINC[o.parametro] ?? o.codigo, display: o.parametro }] };
        base.valueQuantity = { value: o.valor, unit: o.unidade, system: "http://unitsofmeasure.org", code: ucum[o.parametro] ?? o.unidade };
      }
      entries.push({ fullUrl: `urn:uuid:${o.id}`, resource: base });
    }
    const q = a.questionario ?? {};
    const itens = Object.entries(q).filter(([k]) => k !== "preferencias").map(([k, v]) => ({
      linkId: k, answer: (Array.isArray(v) ? v : typeof v === "object" && v !== null ? Object.entries(v).filter(([, x]) => x).map(([x]) => x) : [v])
        .map((x: any) => (typeof x === "number" ? { valueInteger: x } : { valueString: String(x) })),
    }));
    itens.push({ linkId: "preferencias", answer: Object.entries(q.preferencias ?? {}).filter(([, v]) => v !== null && v !== "" && v !== "nao").map(([k, v]) => ({ valueString: `${k}: ${v}` })) });
    entries.push({ fullUrl: `urn:uuid:qr-${a.id}`, resource: {
      resourceType: "QuestionnaireResponse", id: `qr-${a.id}`, meta: tag, status: "completed",
      questionnaire: "urn:simulador:questionario-triagem-v1", subject: { reference: refP }, encounter: { reference: refE },
      authored: a.chegadaEm, item: itens,
    } });
    if (a.cor) entries.push({ fullUrl: `urn:uuid:risco-${a.id}`, resource: {
      resourceType: "Flag", id: `risco-${a.id}`, meta: tag, status: "active",
      category: [{ text: "Classificação de risco (simulada)" }],
      code: { text: `${NOME_COR[a.cor]}${a.corFinal ? " (confirmada pela enfermagem)" : " (sugestão do totem)"}` },
      subject: { reference: refP }, encounter: { reference: refE },
    } });
    for (const s of (a.selos ?? [])) entries.push({ fullUrl: `urn:uuid:selo-${a.id}-${s.codigo}`, resource: {
      resourceType: "Flag", id: `selo-${a.id}-${s.codigo}`, meta: tag, status: s.confirmado === false ? "inactive" : "active",
      category: [{ text: "Preferência legal (Lei 10.048/2000)" }], code: { text: s.rotulo + (s.origem === "autodeclarado" ? " — autodeclarado" : "") },
      subject: { reference: refP }, encounter: { reference: refE },
    } });
    for (const ped of reg.pedidos ?? []) {
      (ped.itens ?? []).forEach((it: any, i: number) => {
        const mrId = `mr-${ped.id}-${i}`;
        entries.push({ fullUrl: `urn:uuid:${mrId}`, resource: {
          resourceType: "MedicationRequest", id: mrId, meta: tag, status: ped.status === "concluido" ? "completed" : ["nao_compareceu", "cancelado"].includes(ped.status) ? "stopped" : "active",
          intent: "order", category: [{ text: ped.tipo === "farmacia" ? "Uso domiciliar — retirar na farmácia" : "Administração na unidade" }],
          medicationCodeableConcept: { text: it.medicamento }, subject: { reference: refP }, encounter: { reference: refE },
          authoredOn: ped.criadoEm, requester: { display: a.medicoNome ?? "" },
          dosageInstruction: [{ text: it.posologia, route: { text: it.via } }],
          dispenseRequest: it.quantidade ? { quantity: { unit: it.quantidade } } : undefined,
        } });
        if (it.situacao && it.situacao !== "pendente") {
          const feito = it.situacao === "administrado" || it.situacao === "dispensado";
          entries.push({ fullUrl: `urn:uuid:ev-${mrId}`, resource: ped.tipo === "farmacia" ? {
            resourceType: "MedicationDispense", id: `ev-${mrId}`, meta: tag, status: feito ? "completed" : "declined",
            medicationCodeableConcept: { text: it.medicamento }, subject: { reference: refP }, authorizingPrescription: [{ reference: `MedicationRequest/${mrId}` }],
            whenHandedOver: feito ? it.horario : undefined, quantity: it.quantidadeEntregue ? { unit: it.quantidadeEntregue } : undefined,
            performer: [{ actor: { display: it.responsavel } }], note: it.obs ? [{ text: it.obs }] : undefined,
          } : {
            resourceType: "MedicationAdministration", id: `ev-${mrId}`, meta: tag, status: feito ? "completed" : "not-done",
            medicationCodeableConcept: { text: it.medicamento }, subject: { reference: refP }, context: { reference: refE },
            request: { reference: `MedicationRequest/${mrId}` }, effectiveDateTime: it.horario,
            performer: [{ actor: { display: it.responsavel } }], dosage: { text: it.posologia, route: { text: it.via } },
            note: it.obs ? [{ text: it.obs }] : undefined,
          } });
        }
      });
    }
    const aud = await sql`select id, "criadoEm", "usuarioNome", perfil, acao from auditoria where "atendimentoId" = ${a.id} order by "criadoEm"`;
    for (const e of aud) entries.push({ fullUrl: `urn:uuid:${e.id}`, resource: {
      resourceType: "AuditEvent", id: e.id, meta: tag, type: { code: e.acao, display: e.acao }, recorded: e.criadoEm,
      agent: [{ who: { display: `${e.usuarioNome} (${e.perfil})` }, requestor: e.perfil !== "sistema" }],
      source: { observer: { display: cfg.unidade } }, entity: [{ what: { reference: refE } }],
    } });
  }
  return {
    resourceType: "Bundle", type: "collection", timestamp: new Date().toISOString(),
    meta: { tag: [{ system: "urn:simulador", code: "SIMULACAO", display: "AMBIENTE DE SIMULAÇÃO — DADOS FICTÍCIOS" }] },
    total: entries.length, entry: entries,
  };
}

// =====================================================================
// ROTEADOR CENTRAL
// =====================================================================
const ACOES: Record<string, (c: Ctx) => Promise<any>> = {
  // públicas
  config_publica: configPublica,
  contas_teste: contasTeste,
  cidadao_login: cidadaoLogin,
  equipe_login: equipeLogin,
  sessao_sair: sessaoSair,
  totem_ping: totemPing,
  totem_ajuda: totemAjuda,
  painel_estado: painelEstado,
  // cidadão (totem / portal)
  totem_medir: totemMedir,
  totem_finalizar: totemFinalizar,
  totem_cancelar: totemCancelar,
  portal_resumo: portalResumo,
  portal_registro: portalRegistro,
  portal_autorregistro: portalAutorregistro,
  portal_revogar_consentimento: portalRevogarConsentimento,
  portal_fhir: portalFhir,
  // equipe (CRM)
  fila_listar: filaListar,
  atendimento_detalhe: atendimentoDetalhe,
  pacientes_listar: pacientesListar,
  recepcao_adicionar: recepcaoAdicionar,
  recepcao_confirmar_identidade: recepcaoConfirmarIdentidade,
  recepcao_confirmar_selo: recepcaoConfirmarSelo,
  nao_compareceu: naoCompareceu,
  alerta_resolver: alertaResolver,
  enfermagem_classificar: enfermagemClassificar,
  enfermagem_repetir_sinais: enfermagemRepetirSinais,
  medico_chamar_proximo: medicoChamarProximo,
  medico_chamar_novamente: medicoChamarNovamente,
  medico_iniciar: medicoIniciar,
  medico_finalizar: medicoFinalizar,
  pedidos_listar: pedidosListar,
  pedido_detalhe: pedidoDetalhe,
  pedido_chamar: pedidoChamar,
  pedido_rechamar: pedidoRechamar,
  pedido_iniciar: pedidoIniciar,
  pedido_concluir: pedidoConcluir,
  pedido_nao_compareceu: pedidoNaoCompareceu,
  gestor_dashboard: gestorDashboard,
  gestor_auditoria: gestorAuditoria,
  // admin
  admin_config_obter: adminConfigObter,
  admin_config_salvar: adminConfigSalvar,
  admin_chegada_aleatoria: adminChegadaAleatoria,
  admin_resetar_dia: adminResetarDia,
  admin_popular_demo: adminPopularDemo,
  admin_listar_atendimentos: adminListarAtendimentos,
  admin_exportar_fhir: adminExportarFhir,
  admin_reenviar: adminReenviar,
};

// Sem sessão
const PUBLICAS = new Set([
  "config_publica", "contas_teste", "cidadao_login", "equipe_login", "sessao_sair", "totem_ping", "totem_ajuda", "painel_estado",
]);

// Sessão de cidadão (Portal do Governo — SIMULADOR)
const CIDADAO = new Set([
  "totem_medir", "totem_finalizar", "totem_cancelar",
  "portal_resumo", "portal_registro", "portal_autorregistro", "portal_revogar_consentimento", "portal_fhir",
]);

// Sessão de equipe — perfis que podem executar cada ação (admin pode todas)
const EQUIPE: Record<string, string[]> = {
  fila_listar: ["recepcao", "enfermagem", "medico", "gestor"],
  atendimento_detalhe: ["recepcao", "enfermagem", "medico"],
  pacientes_listar: ["recepcao"],
  recepcao_adicionar: ["recepcao"],
  recepcao_confirmar_identidade: ["recepcao"],
  recepcao_confirmar_selo: ["recepcao", "enfermagem"],
  nao_compareceu: ["recepcao", "medico"],
  alerta_resolver: ["recepcao", "enfermagem"],
  enfermagem_classificar: ["enfermagem"],
  enfermagem_repetir_sinais: ["enfermagem"],
  medico_chamar_proximo: ["medico"],
  medico_chamar_novamente: ["medico"],
  medico_iniciar: ["medico"],
  medico_finalizar: ["medico"],
  pedidos_listar: ["enfermagem", "farmacia", "gestor"],
  pedido_detalhe: ["enfermagem", "farmacia"],
  pedido_chamar: ["enfermagem", "farmacia"],
  pedido_rechamar: ["enfermagem", "farmacia"],
  pedido_iniciar: ["enfermagem", "farmacia"],
  pedido_concluir: ["enfermagem", "farmacia"],
  pedido_nao_compareceu: ["enfermagem", "farmacia"],
  gestor_dashboard: ["gestor"],
  gestor_auditoria: ["gestor"],
};

// Só administrador
const ADMIN = new Set([
  "admin_config_obter", "admin_config_salvar", "admin_chegada_aleatoria", "admin_resetar_dia", "admin_popular_demo",
  "admin_listar_atendimentos", "admin_exportar_fhir", "admin_reenviar",
]);

// Confere se toda ação está registrada e classificada (evita "ação desconhecida" silenciosa)
function verificarRoteador(): string[] {
  const erros: string[] = [];
  const listas: [string, string[]][] = [
    ["PUBLICAS", [...PUBLICAS]], ["CIDADAO", [...CIDADAO]], ["EQUIPE", Object.keys(EQUIPE)], ["ADMIN", [...ADMIN]],
  ];
  for (const [nome, l] of listas) for (const a of l) if (!ACOES[a]) erros.push(`${a} está em ${nome} mas não existe em ACOES`);
  for (const a of Object.keys(ACOES)) {
    const n = listas.filter(([, l]) => l.includes(a)).length;
    if (n === 0) erros.push(`${a} existe em ACOES mas não está em nenhuma lista (PUBLICAS/CIDADAO/EQUIPE/ADMIN)`);
    if (n > 1) erros.push(`${a} está em mais de uma lista`);
  }
  return erros;
}
const ERROS_ROTEADOR = verificarRoteador();
if (ERROS_ROTEADOR.length) console.error("ROTEADOR INCONSISTENTE:", ERROS_ROTEADOR);

async function executar(acao: string, dados: any, token: string | undefined) {
  if (ERROS_ROTEADOR.length) throw new ErroApi("Roteador inconsistente: " + ERROS_ROTEADOR.join("; "), 500);
  const fn = ACOES[acao];
  if (!fn) throw new ErroApi(`Ação desconhecida: "${acao}". Registre-a em ACOES e em uma das listas do roteador.`, 404);
  const cfg = await lerConfig();
  const ctx: Ctx = { dados, sessao: null, cfg };
  if (PUBLICAS.has(acao)) {
    ctx.sessao = await lerSessao(token);
    return await fn(ctx);
  }
  const s = await lerSessao(token);
  exigir(s, "Sessão expirada ou inexistente. Entre novamente.", 401);
  ctx.sessao = s;
  if (CIDADAO.has(acao)) {
    exigir(s.tipo === "cidadao", "Esta ação é do cidadão.", 403);
    const p = (await sql`select ${COLS_PACIENTE} from pacientes where id = ${s.refId}`)[0];
    exigir(p, "Conta não encontrada.", 401);
    ctx.paciente = p;
    return await fn(ctx);
  }
  exigir(s.tipo === "equipe", "Esta ação é da equipe da unidade.", 403);
  const u = (await sql`select id, login, nome, perfil, consultorio from usuarios where id = ${s.refId} and ativo`)[0];
  exigir(u, "Usuário inativo.", 401);
  ctx.usuario = u as any;
  if (ADMIN.has(acao)) {
    exigir(u.perfil === "admin", "Ação exclusiva do administrador.", 403);
    return await fn(ctx);
  }
  const perfis = EQUIPE[acao];
  exigir(u.perfil === "admin" || perfis.includes(u.perfil), `Seu perfil (${u.perfil}) não pode executar esta ação.`, 403);
  return await fn(ctx);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const json = (corpo: any, status = 200) =>
    new Response(JSON.stringify(corpo), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
  if (req.method !== "POST") return json({ ok: false, erro: "Use POST com { acao, dados, sessao }." }, 405);
  let corpo: any;
  try {
    corpo = await req.json();
  } catch {
    return json({ ok: false, erro: "Corpo da requisição não é JSON." }, 400);
  }
  try {
    const dados = await executar(String(corpo?.acao ?? ""), corpo?.dados ?? {}, corpo?.sessao);
    return json({ ok: true, dados });
  } catch (e) {
    if (e instanceof ErroApi) return json({ ok: false, erro: e.message }, e.status);
    console.error(corpo?.acao, e);
    return json({ ok: false, erro: "Erro interno: " + ((e as Error)?.message ?? String(e)) }, 500);
  }
});
