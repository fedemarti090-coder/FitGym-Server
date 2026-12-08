import { GoogleGenAI, Type } from "@google/genai";

const MODEL = process.env.GEMINI_MODEL || "gemini-4-hydrogen";
const PROMPT =
    "Sei un nutrizionista esperto. Analizza la foto del pasto, stima gli ingredienti visibili, il nome del piatto (metti semplicemente i componenti principali senza nomi troppo lunghi e sempre in italiano) e calcola i macronutrienti totali.";
const EXPECTED_KEYS = ["dish_name", "calories", "protein", "carbs", "fat"];

const RETRY_CONFIG = {
    maxAttempts: 3,
    baseDelayMs: 2_500,
    maxDelayMs: 8_000,
};

const macroSchema = {
    type: Type.OBJECT,
    properties: {
        dish_name: { type: Type.STRING },
        calories: { type: Type.NUMBER },
        protein: { type: Type.NUMBER },
        carbs: { type: Type.NUMBER },
        fat: { type: Type.NUMBER },
    },
    required: EXPECTED_KEYS,
};

function detectImageMimeType(buffer, contentType) {
    if (
        buffer.length >= 3 &&
        buffer[0] === 0xff &&
        buffer[1] === 0xd8 &&
        buffer[2] === 0xff
    ) {
        return "image/jpeg";
    }
    if (
        buffer.length >= 8 &&
        buffer
            .subarray(0, 8)
            .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    ) {
        return "image/png";
    }
    if (
        buffer.length >= 12 &&
        buffer.toString("ascii", 0, 4) === "RIFF" &&
        buffer.toString("ascii", 8, 12) === "WEBP"
    ) {
        return "image/webp";
    }
    if (
        buffer.length >= 6 &&
        ["GIF87a", "GIF89a"].includes(buffer.toString("ascii", 0, 6))
    ) {
        return "image/gif";
    }
    if (contentType?.startsWith("image/")) {
        return contentType;
    }
    return null;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDailyQuotaExhausted(err) {
    const raw =
        JSON.stringify(err ?? "").toLowerCase() +
        " " +
        String(err?.message ?? "").toLowerCase();
    return (
        raw.includes("perday") ||
        raw.includes("requests per day") ||
        raw.includes("please retry in")
    );
}

function isRetryableError(err) {
    if (isDailyQuotaExhausted(err)) {
        return false;
    }

    const status = err?.status ?? err?.statusCode ?? err?.cause?.status;
    if ([408, 429, 500, 502, 503, 504].includes(Number(status))) {
        return true;
    }

    const msg = String(err?.message ?? "").toLowerCase();
    return [
        "429",
        "500",
        "502",
        "503",
        "504",
        "overloaded",
        "too many requests",
        "resource_exhausted",
        "unavailable",
        "busy",
        "timeout",
        "timed out",
        "econnreset",
        "etimedout",
        "fetch failed",
    ].some((needle) => msg.includes(needle));
}

function computeBackoffMs(attempt) {
    const exp = Math.min(
        RETRY_CONFIG.maxDelayMs,
        RETRY_CONFIG.baseDelayMs * 2 ** (attempt - 1)
    );
    const jitter = exp * 0.2 * (Math.random() * 2 - 1);
    return Math.max(1_000, Math.round(exp + jitter));
}

export async function gemini_Analyze_Meal_Img(imageUrl, options = {}) {
    const maxAttempts = options.maxAttempts ?? RETRY_CONFIG.maxAttempts;
    const startedAt = Date.now();
    let stage = "configurazione";
    const log = (message) =>
        console.log(
            `[${new Date().toISOString()}] [${Date.now() - startedAt}ms] ${message}`
        );

    if (!process.env.GEMINI_API_KEY) {
        throw new Error(
            "GEMINI_API_KEY non configurata nelle variabili d'ambiente"
        );
    }
    if (typeof imageUrl !== "string" || imageUrl.length === 0) {
        throw new Error("URL dell'immagine non valido");
    }

    stage = "download immagine";
    log("Download immagine in corso");
    const imageResponse = await fetch(imageUrl, {
        signal: AbortSignal.timeout(30_000),
    });
    log(`Risposta download immagine: HTTP ${imageResponse.status}`);
    if (!imageResponse.ok) {
        throw new Error(
            `Download immagine fallito: HTTP ${imageResponse.status}`
        );
    }

    const contentType = imageResponse.headers
        .get("content-type")
        ?.split(";")[0]
        .trim();
    const imageBuffer = Buffer.from(await imageResponse.arrayBuffer());
    if (imageBuffer.length === 0) {
        throw new Error("L'immagine scaricata è vuota");
    }
    const mimeType = detectImageMimeType(imageBuffer, contentType);
    if (!mimeType) {
        throw new Error(
            `Tipo di contenuto immagine non valido: header "${contentType ?? "assente"}" e formato non riconosciuto`
        );
    }
    log(`Immagine ricevuta: ${mimeType}, ${imageBuffer.length} byte`);

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            stage = "richiesta Gemini";
            log(
                `Invio richiesta di analisi al modello ${MODEL} (tentativo ${attempt}/${maxAttempts})`
            );

            const response = await ai.models.generateContent({
                model: MODEL,
                contents: [
                    {
                        inlineData: {
                            mimeType,
                            data: imageBuffer.toString("base64"),
                        },
                    },
                    PROMPT,
                ],
                config: {
                    responseMimeType: "application/json",
                    responseSchema: macroSchema,
                    temperature: 0.2,
                },
            });

            stage = "validazione risposta";
            let result;
            try {
                result = JSON.parse(response.text);
            } catch (error) {
                throw new Error(
                    `La risposta di Gemini non contiene JSON valido: ${error.message}`
                );
            }

            if (
                !result ||
                typeof result.dish_name !== "string" ||
                EXPECTED_KEYS
                    .filter((key) => key !== "dish_name")
                    .some(
                        (key) =>
                            typeof result[key] !== "number" ||
                            !Number.isFinite(result[key])
                    )
            ) {
                throw new Error(
                    "Gemini ha restituito un JSON con una struttura non valida"
                );
            }

            log("Analisi Gemini completata");
            return Object.fromEntries(
                EXPECTED_KEYS.map((key) => [key, result[key]])
            );
        } catch (error) {
            if (isDailyQuotaExhausted(error)) {
                error.message = `Quota giornaliera Gemini esaurita per ${MODEL}`;
                throw error;
            }

            const canRetry =
                attempt < maxAttempts && isRetryableError(error);

            if (!canRetry) {
                error.message = `Errore durante la fase "${stage}" (tentativo ${attempt}/${maxAttempts}): ${error.message}`;
                throw error;
            }

            const waitMs = computeBackoffMs(attempt);
            log(
                `Gemini non disponibile (tentativo ${attempt}/${maxAttempts}): ${error.message}. Nuovo tentativo tra ${Math.round(waitMs / 1000)}s...`
            );
            await sleep(waitMs);
        }
    }
}