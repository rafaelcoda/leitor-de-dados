import type { Context, Config } from "@netlify/functions";

const SYSTEM_PROMPT = `Você é um assistente especializado em extrair dados de documentos de identidade brasileiros (RG, CIN - Carteira de Identidade Nacional, CNH, CPF, passaporte).

Analise o documento fornecido e responda APENAS com um objeto JSON válido (sem markdown, sem texto antes ou depois), seguindo exatamente este formato:

{
  "document_type": "RG | CIN | CNH | CPF | PASSPORTE | UNKNOWN",
  "full_name": string ou null,
  "document_number": string ou null,
  "cpf": string ou null,
  "date_of_birth": "YYYY-MM-DD" ou null,
  "issue_date": "YYYY-MM-DD" ou null,
  "expiry_date": "YYYY-MM-DD" ou null,
  "issuing_authority": string ou null,
  "extra_fields": objeto com campos específicos do tipo de documento (ex.: naturalidade, filiacao, categoria da CNH, MRZ do passaporte, etc.),
  "low_confidence_fields": array de strings explicando campos incertos,
  "image_quality_notes": string ou null
}

Regras importantes:
- Transcreva exatamente o que está impresso, sem reformatar nomes ou números.
- Se um caractere estiver ilegível ou ambíguo, use null para o campo e explique em low_confidence_fields. Nunca invente um dígito.
- Se um campo inteiro não estiver visível no documento, use null.
- Datas sempre em formato ISO (YYYY-MM-DD).
- Responda em português.`;

function isValidCpf(cpf: string | null | undefined): boolean | null {
  if (!cpf) return null;
  const digits = cpf.replace(/\D/g, "");
  if (digits.length !== 11 || digits === digits[0].repeat(11)) return false;

  const checkDigit = (base: string, weightStart: number) => {
    let total = 0;
    for (let i = 0; i < base.length; i++) {
      total += parseInt(base[i], 10) * (weightStart - i);
    }
    const remainder = (total * 10) % 11;
    return remainder === 10 ? 0 : remainder;
  };

  const d1 = checkDigit(digits.slice(0, 9), 10);
  const d2 = checkDigit(digits.slice(0, 10), 11);
  return digits.slice(-2) === `${d1}${d2}`;
}

export default async (req: Request, context: Context) => {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Método não permitido." }), {
      status: 405,
      headers: { "content-type": "application/json" },
    });
  }

  let body: { fileBase64?: string; mediaType?: string; fileName?: string };
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Corpo da requisição inválido." }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  const { fileBase64, mediaType } = body;
  if (!fileBase64 || !mediaType) {
    return new Response(JSON.stringify({ error: "Arquivo ausente ou inválido." }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  const apiKey = Netlify.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) {
    return new Response(
      JSON.stringify({ error: "ANTHROPIC_API_KEY não está configurada nas variáveis de ambiente do site." }),
      { status: 500, headers: { "content-type": "application/json" } }
    );
  }

  const isPdf = mediaType === "application/pdf";
  const documentBlock = isPdf
    ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: fileBase64 } }
    : { type: "image", source: { type: "base64", media_type: mediaType, data: fileBase64 } };

  let apiResponse: Response;
  try {
    apiResponse = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-sonnet-5",
        max_tokens: 2048,
        system: SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: [
              documentBlock,
              {
                type: "text",
                text: "Extraia os dados deste documento de identidade e responda apenas com o JSON, sem nenhum texto adicional.",
              },
            ],
          },
        ],
      }),
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: "Falha ao contatar a API da Claude.", details: String(err) }), {
      status: 502,
      headers: { "content-type": "application/json" },
    });
  }

  if (!apiResponse.ok) {
    const errText = await apiResponse.text();
    return new Response(JSON.stringify({ error: "A API da Claude retornou um erro.", details: errText }), {
      status: 502,
      headers: { "content-type": "application/json" },
    });
  }

  const data = await apiResponse.json();
  const rawText: string = data?.content?.[0]?.text ?? "";
  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return new Response(
      JSON.stringify({ error: "Não foi possível interpretar a resposta como JSON.", raw: rawText }),
      { status: 502, headers: { "content-type": "application/json" } }
    );
  }

  if (typeof parsed.cpf === "string" || parsed.cpf === null) {
    parsed.cpf_checksum_valid = isValidCpf(parsed.cpf as string | null);
  }

  return new Response(JSON.stringify(parsed), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

export const config: Config = {
  path: "/api/extract",
};
