/**
 * On-device embedding engine for iPhone Safari.
 * - Starts immediately with a zero-MB local token-hash + synonym vectorizer (works offline right away).
 * - Optionally downloads `Xenova/all-MiniLM-L6-v2` (~23 MB quantized ONNX) via Transformers.js
 *   into the iPhone's browser cache for true neural semantic search & categorization.
 */

const CATEGORY_SEEDS = {
  "Food & Dining": "swiggy zomato restaurant cafe coffee tea breakfast lunch dinner snacks food delivery bakery",
  "Groceries": "instamart blinkit zepto bigbasket supermarket vegetables fruits milk grocery store dmart",
  "Transport": "uber ola rapido auto cab metro train irctc flight petrol fuel commute parking fastag",
  "Bills & Utilities": "electricity bescom power broadband wifi airtel jio recharge gas water rent utility bill",
  "Shopping": "amazon flipkart myntra clothes electronics shoes retail online shopping order",
  "Health": "pharmacy medicine doctor hospital clinic lab test gym fitness apollo 1mg",
  "Subscriptions": "netflix spotify youtube apple icloud prime membership hotstar subscription",
};

const SYNONYMS = {
  commute: ["uber", "ola", "rapido", "metro", "petrol", "fuel", "cab", "auto", "train"],
  coffee: ["starbucks", "blue", "tokai", "cafe", "bakery", "latte", "espresso"],
  food: ["swiggy", "zomato", "restaurant", "dinner", "lunch", "snacks", "cafe"],
  groceries: ["instamart", "blinkit", "zepto", "bigbasket", "dmart", "milk", "vegetables"],
  bills: ["electricity", "bescom", "airtel", "jio", "broadband", "wifi", "rent", "gas"],
};

let neuralPipeline = null;
let categoryPrototypes = null;
let mode = "local"; // "local" | "minilm"

export function getEmbeddingMode() {
  return mode;
}

/** Downloads and initializes quantized all-MiniLM-L6-v2 (~23 MB) inside the browser. */
export async function loadMiniLM(onProgress) {
  if (neuralPipeline) {
    mode = "minilm";
    return true;
  }
  const { pipeline, env } = await import(
    "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.4.0"
  );
  env.allowLocalModels = false;
  env.useBrowserCache = true;

  neuralPipeline = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", {
    dtype: "q8",
    progress_callback: (info) => {
      if (onProgress && typeof info.progress === "number") {
        onProgress(Math.round(info.progress));
      }
    },
  });

  mode = "minilm";
  categoryPrototypes = null;
  await ensureCategoryPrototypes();
  return true;
}

export async function embedText(text) {
  const cleaned = (text || "").trim().toLowerCase();
  if (!cleaned) return [];

  if (neuralPipeline) {
    const out = await neuralPipeline(cleaned, { pooling: "mean", normalize: true });
    return Array.from(out.data);
  }
  return fastLocalVector(cleaned, 128);
}

export const CATEGORIES = Object.keys(CATEGORY_SEEDS).concat(["Other"]);

export async function predictCategoryWithEmbedding(text, currentCategory, personalCategoryVectors = []) {
  const vec = await embedText(text);

  // 1. Personal few-shot k-NN override (user's own recategorizations always win when close)
  if (personalCategoryVectors.length && vec.length) {
    let bestPersonalCat = null;
    let bestPersonalScore = mode === "minilm" ? 0.56 : 0.40;

    for (const fb of personalCategoryVectors) {
      let fbVec = fb.embedding;
      if (!Array.isArray(fbVec) || fbVec.length !== vec.length) {
        fbVec = await embedText(fb.text);
      }
      const score = cosineSimilarity(vec, fbVec);
      if (score > bestPersonalScore) {
        bestPersonalScore = score;
        bestPersonalCat = fb.label;
      }
    }
    if (bestPersonalCat) return bestPersonalCat;
  }

  if (currentCategory && currentCategory !== "Other") return currentCategory;
  const protos = await ensureCategoryPrototypes();

  let bestCat = "Other";
  let bestScore = mode === "minilm" ? 0.28 : 0.15;

  for (const [cat, pVec] of Object.entries(protos)) {
    const score = cosineSimilarity(vec, pVec);
    if (score > bestScore) {
      bestScore = score;
      bestCat = cat;
    }
  }
  return bestCat;
}

/**
 * Personal Few-Shot Email Classifier (Zero-Training On-Device k-NN):
 * Compares a new email against the user's saved "not_actionable" vs "actionable" examples.
 * Returns:
 *   - "suppress": strongly resembles emails the user marked "Not Actionable"
 *   - "boost": strongly resembles emails the user previously confirmed as real actions
 *   - "neutral": no strong personal match (fall back to parser)
 */
export async function classifyEmailWithPersonalVectors(emailText, personalEmailVectors = []) {
  if (!personalEmailVectors.length || !emailText) return "neutral";
  const vec = await embedText(emailText);
  if (!vec.length) return "neutral";

  let maxSuppress = 0;
  let maxActionable = 0;

  for (const fb of personalEmailVectors) {
    let fbVec = fb.embedding;
    if (!Array.isArray(fbVec) || fbVec.length !== vec.length) {
      fbVec = await embedText(fb.text);
    }
    const score = cosineSimilarity(vec, fbVec);
    if (fb.label === "not_actionable" && score > maxSuppress) maxSuppress = score;
    if (fb.label === "actionable" && score > maxActionable) maxActionable = score;
  }

  const suppressThreshold = mode === "minilm" ? 0.58 : 0.42;
  const boostThreshold = mode === "minilm" ? 0.64 : 0.50;

  if (maxSuppress >= suppressThreshold && maxSuppress > maxActionable + 0.04) {
    return "suppress";
  }
  if (maxActionable >= boostThreshold && maxActionable > maxSuppress + 0.06) {
    return "boost";
  }
  return "neutral";
}

export async function semanticSearch(query, transactions, topK = 6) {
  const qVec = await embedText(query);
  if (!qVec.length) return [];

  const scored = [];
  for (const tx of transactions) {
    let vec = tx.embedding;
    if (!Array.isArray(vec) || vec.length !== qVec.length) {
      vec = await embedText(`${tx.merchant} ${tx.category} ${tx.account} ${tx.rawText}`);
    }
    const score = cosineSimilarity(qVec, vec);
    const threshold = mode === "minilm" ? 0.26 : 0.12;
    if (score >= threshold) {
      scored.push({ tx, score });
    }
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map((x) => x.tx);
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

async function ensureCategoryPrototypes() {
  if (categoryPrototypes) return categoryPrototypes;
  categoryPrototypes = {};
  for (const [cat, seed] of Object.entries(CATEGORY_SEEDS)) {
    categoryPrototypes[cat] = await embedText(seed);
  }
  return categoryPrototypes;
}

function fastLocalVector(text, dims = 128) {
  const vec = new Float32Array(dims);
  const rawTokens = text.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
  const expanded = [];

  for (const tok of rawTokens) {
    expanded.push(tok);
    if (SYNONYMS[tok]) expanded.push(...SYNONYMS[tok]);
  }

  for (const tok of expanded) {
    let h = 2166136261;
    for (let i = 0; i < tok.length; i++) {
      h ^= tok.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    vec[(h >>> 0) % dims] += 1;
  }

  let norm = 0;
  for (let i = 0; i < dims; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < dims; i++) vec[i] /= norm;
  }
  return Array.from(vec);
}
