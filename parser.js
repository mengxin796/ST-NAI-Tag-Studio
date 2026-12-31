// NAI V4.5 / V5 Prompt Parser, Converter, Sorter & PNG / Stealth PNGInfo Extractor
// Tailored for SillyTavern + 柏宝绘 (ST-BaiBai-Image)

export const DEFAULT_UC_V45 =
  'lowres, artistic error, film grain, scanartifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, too many watermarks, negative space, blank page';

export const DEFAULT_UC_V5 =
  'lowres, artistic error, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, multiple views, logo, watermark, signature, text';

const SD_FILLER_TAGS = new Set([
  'highly detailed',
  'extremely detailed',
  'ultra detailed',
  'ultra-detailed',
  'intricate details',
  'highres',
  '8k',
  '4k',
  'uhd',
  'raw photo',
  'photorealistic',
]);

const SYNONYM_CANONICAL = {
  'spread legs': 'legs spread',
  'glossy skin': 'shiny skin',
  'enormous breasts': 'huge breasts',
  'gigantic breasts': 'huge breasts',
  'massive breasts': 'huge breasts',
};

const SAMPLER_LABELS = {
  k_euler: 'Euler',
  k_euler_ancestral: 'Euler Ancestral',
  k_dpmpp_2s_ancestral: 'DPM++ 2S Ancestral',
  k_dpmpp_2m: 'DPM++ 2M',
  k_dpmpp_2m_sde: 'DPM++ 2M SDE',
  k_dpmpp_sde: 'DPM++ SDE',
  ddim: 'DDIM',
  ddim_v3: 'DDIM',
};

const SAMPLER_REVERSE = {
  euler: 'k_euler',
  'euler a': 'k_euler_ancestral',
  'euler ancestral': 'k_euler_ancestral',
  'dpm++ 2s ancestral': 'k_dpmpp_2s_ancestral',
  'dpm++ 2s a': 'k_dpmpp_2s_ancestral',
  'dpm++ 2m': 'k_dpmpp_2m',
  'dpm++ 2m sde': 'k_dpmpp_2m_sde',
  'dpm++ sde': 'k_dpmpp_sde',
  ddim: 'ddim_v3',
};

const SCHEDULE_LABELS = {
  karras: 'Karras(推荐)',
  native: 'Native',
  exponential: 'Exponential',
  polyexponential: 'Polyexponential',
};

const SCHEDULE_REVERSE = {
  karras: 'karras',
  native: 'native',
  exponential: 'exponential',
  polyexponential: 'polyexponential',
};

function formatSamplerName(raw) {
  const key = String(raw || '').trim().toLowerCase();
  return SAMPLER_LABELS[key] || String(raw || '').trim();
}

function toRawSampler(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (SAMPLER_LABELS[key]) return key === 'ddim' ? 'ddim_v3' : key;
  return SAMPLER_REVERSE[key] || '';
}

function formatScheduleName(raw) {
  const key = String(raw || '').trim().toLowerCase();
  return SCHEDULE_LABELS[key] || String(raw || '').trim();
}

function toRawSchedule(raw) {
  const key = String(raw || '').trim().toLowerCase().replace(/\(推荐\)$/, '');
  return SCHEDULE_REVERSE[key] || '';
}

// ---------------- PNG & Stealth PNGInfo Extraction ----------------

async function inflateBytes(bytes, format) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前浏览器不支持内置解压流');
  }
  const ds = new DecompressionStream(format);
  const writer = ds.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const ab = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(ab);
}

function readUint32BE(view, offset) {
  return view.getUint32(offset, false);
}

function decodeLatin1(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

async function parsePngChunks(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  if (
    bytes.length < 8 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47
  ) {
    return null;
  }

  const view = new DataView(arrayBuffer);
  const chunks = {};
  let width = 0;
  let height = 0;
  let offset = 8;

  while (offset + 8 <= bytes.length) {
    const length = readUint32BE(view, offset);
    const type = decodeLatin1(bytes.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > bytes.length) break;
    const data = bytes.subarray(dataStart, dataEnd);

    if (type === 'IHDR' && length >= 8) {
      width = readUint32BE(view, dataStart);
      height = readUint32BE(view, dataStart + 4);
    } else if (type === 'tEXt') {
      const nul = data.indexOf(0);
      if (nul > 0) {
        const key = decodeLatin1(data.subarray(0, nul));
        const val = new TextDecoder('utf-8', { fatal: false }).decode(data.subarray(nul + 1));
        chunks[key] = val;
      }
    } else if (type === 'zTXt') {
      const nul = data.indexOf(0);
      if (nul > 0 && nul + 2 < data.length) {
        const key = decodeLatin1(data.subarray(0, nul));
        try {
          const inflated = await inflateBytes(data.subarray(nul + 2), 'deflate');
          chunks[key] = new TextDecoder('utf-8', { fatal: false }).decode(inflated);
        } catch {
          // ignore malformed zTXt
        }
      }
    } else if (type === 'iTXt') {
      const nul1 = data.indexOf(0);
      if (nul1 > 0 && nul1 + 3 < data.length) {
        const key = decodeLatin1(data.subarray(0, nul1));
        const compFlag = data[nul1 + 1];
        const nul2 = data.indexOf(0, nul1 + 3);
        const nul3 = nul2 >= 0 ? data.indexOf(0, nul2 + 1) : -1;
        if (nul3 >= 0) {
          const textBytes = data.subarray(nul3 + 1);
          try {
            const raw = compFlag === 1 ? await inflateBytes(textBytes, 'deflate') : textBytes;
            chunks[key] = new TextDecoder('utf-8', { fatal: false }).decode(raw);
          } catch {
            // ignore malformed iTXt
          }
        }
      }
    } else if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4;
  }

  return { width, height, chunks };
}

async function readStealthPngInfo(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('图片加载失败'));
      el.src = url;
    });

    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) return null;

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0);
    const { data } = ctx.getImageData(0, 0, w, h);

    const sigLen = 15;
    const totalPixels = w * h;
    if (totalPixels < (sigLen + 4) * 8) return null;

    function readBytesFromAlpha(startByte, count) {
      const out = new Uint8Array(count);
      const startBit = startByte * 8;
      for (let b = 0; b < count; b++) {
        let val = 0;
        for (let bit = 0; bit < 8; bit++) {
          const idx = startBit + b * 8 + bit;
          const x = Math.floor(idx / h);
          const y = idx % h;
          const p = (y * w + x) * 4;
          val = (val << 1) | (data[p + 3] & 1);
        }
        out[b] = val;
      }
      return out;
    }

    const header = decodeLatin1(readBytesFromAlpha(0, sigLen));
    if (header !== 'stealth_pngcomp' && header !== 'stealth_pnginfo') return null;

    const lenBytes = readBytesFromAlpha(sigLen, 4);
    const bitLen =
      ((lenBytes[0] << 24) >>> 0) |
      (lenBytes[1] << 16) |
      (lenBytes[2] << 8) |
      lenBytes[3];
    const byteLen = Math.floor(bitLen / 8);
    if (byteLen <= 0 || (sigLen + 4 + byteLen) * 8 > totalPixels) return null;

    const payload = readBytesFromAlpha(sigLen + 4, byteLen);
    const jsonStr =
      header === 'stealth_pngcomp'
        ? new TextDecoder('utf-8', { fatal: false }).decode(await inflateBytes(payload, 'gzip'))
        : new TextDecoder('utf-8', { fatal: false }).decode(payload);

    return { width: w, height: h, stealth: JSON.parse(jsonStr) };
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function normalizeNaiMetadata(meta, extra = {}) {
  let commentObj = null;
  if (typeof meta.Comment === 'string') {
    try {
      commentObj = JSON.parse(meta.Comment);
    } catch {
      commentObj = null;
    }
  } else if (meta.Comment && typeof meta.Comment === 'object') {
    commentObj = meta.Comment;
  } else if (meta.prompt || meta.v4_prompt || meta.steps) {
    commentObj = meta;
  }

  let positive = '';
  let negative = '';
  const characters = [];
  const params = {};
  const rawParams = {};

  if (commentObj) {
    if (commentObj.v4_prompt && commentObj.v4_prompt.caption) {
      positive = commentObj.v4_prompt.caption.base_caption || '';
      const chars = commentObj.v4_prompt.caption.char_captions || [];
      const negChars =
        (commentObj.v4_negative_prompt &&
          commentObj.v4_negative_prompt.caption &&
          commentObj.v4_negative_prompt.caption.char_captions) ||
        [];
      chars.forEach((c, i) => {
        const posText = (c && c.char_caption) || '';
        const negText = (negChars[i] && negChars[i].char_caption) || '';
        if (posText.trim() || negText.trim()) {
          characters.push({ index: i + 1, positive: posText.trim(), negative: negText.trim() });
        }
      });
    } else {
      positive = commentObj.prompt || meta.Description || '';
    }

    if (commentObj.v4_negative_prompt && commentObj.v4_negative_prompt.caption) {
      negative = commentObj.v4_negative_prompt.caption.base_caption || '';
    } else {
      negative = commentObj.uc || '';
    }

    if (commentObj.sampler) {
      params['采样器'] = formatSamplerName(commentObj.sampler);
      rawParams.sampler = toRawSampler(commentObj.sampler) || String(commentObj.sampler);
    }
    if (commentObj.noise_schedule) {
      params['噪声表'] = formatScheduleName(commentObj.noise_schedule);
      rawParams.noiseSchedule = toRawSchedule(commentObj.noise_schedule) || String(commentObj.noise_schedule);
    }
    if (commentObj.steps !== undefined) {
      params['步数'] = String(commentObj.steps);
      rawParams.steps = Number(commentObj.steps);
    }
    if (commentObj.scale !== undefined) {
      params['Scale'] = String(commentObj.scale);
      rawParams.scale = Number(commentObj.scale);
    }
    if (commentObj.cfg_rescale !== undefined) {
      params['Rescale'] = String(commentObj.cfg_rescale);
      rawParams.cfgRescale = Number(commentObj.cfg_rescale);
    }
    if (commentObj.seed !== undefined) {
      params['种子'] = String(commentObj.seed);
      rawParams.seed = Number(commentObj.seed);
    }

    const hasVarietyBoost =
      commentObj.variety_plus === true ||
      (commentObj.skip_cfg_above_sigma !== undefined && commentObj.skip_cfg_above_sigma !== null);
    if (commentObj.variety_plus !== undefined || commentObj.skip_cfg_above_sigma !== undefined) {
      params['Variety Boost'] = hasVarietyBoost ? '开' : '关';
      rawParams.varietyBoost = hasVarietyBoost;
    }

    if (commentObj.width && commentObj.height) {
      params['分辨率'] = `${commentObj.width} × ${commentObj.height}`;
    } else if (extra.width && extra.height) {
      params['分辨率'] = `${extra.width} × ${extra.height}`;
    }
    if (meta.Source) params['来源模型'] = meta.Source;
  } else {
    if (extra.width && extra.height) params['分辨率'] = `${extra.width} × ${extra.height}`;
    if (meta.Source) params['来源模型'] = meta.Source;
    if (meta.Description) positive = meta.Description;
  }

  return {
    sourceType: extra.isStealth ? 'NAI Stealth PNGInfo' : 'NAI PNG 元数据',
    positive,
    negative,
    characters,
    params,
    rawParams,
  };
}

function parseSdParametersText(text, extra = {}) {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  const negIdx = normalized.search(/\nNegative prompt:\s*/i);
  const stepsMatch = normalized.match(/\n(Steps:\s*[^\n]+)$/i);

  let positive = normalized;
  let negative = '';
  const params = {};
  const rawParams = {};

  if (extra.width && extra.height) params['分辨率'] = `${extra.width} × ${extra.height}`;

  let paramLine = '';
  if (stepsMatch) {
    paramLine = stepsMatch[1];
    positive = normalized.slice(0, stepsMatch.index);
  }
  if (negIdx >= 0) {
    const endNeg = stepsMatch ? stepsMatch.index : normalized.length;
    negative = normalized
      .slice(negIdx)
      .replace(/^\nNegative prompt:\s*/i, '')
      .slice(0, endNeg - negIdx)
      .trim();
    positive = normalized.slice(0, negIdx).trim();
  }

  if (paramLine) {
    const pairs = paramLine.split(/,\s*(?=[A-Za-z0-9 _-]+:\s*)/);
    for (const pair of pairs) {
      const idx = pair.indexOf(':');
      if (idx > 0) {
        const k = pair.slice(0, idx).trim();
        const v = pair.slice(idx + 1).trim();
        if (!k || !v) continue;
        const lk = k.toLowerCase();
        if (lk === 'sampler') {
          params['采样器'] = formatSamplerName(v);
          const mapped = toRawSampler(v);
          if (mapped) rawParams.sampler = mapped;
        } else if (lk === 'schedule type') {
          params['噪声表'] = formatScheduleName(v);
          const mapped = toRawSchedule(v);
          if (mapped) rawParams.noiseSchedule = mapped;
        } else if (lk === 'steps') {
          params['步数'] = v;
          rawParams.steps = Number(v);
        } else if (lk === 'cfg scale') {
          params['Scale'] = v;
          rawParams.scale = Number(v);
        } else if (lk === 'seed') {
          params['种子'] = v;
          rawParams.seed = Number(v);
        } else if (lk === 'size') {
          params['分辨率'] = v;
        } else if (lk === 'model') {
          params['来源模型'] = v;
        } else {
          params[k] = v;
        }
      }
    }
  }

  return {
    sourceType: 'SD WebUI 元数据',
    positive: positive.trim(),
    negative: negative.trim(),
    characters: [],
    params,
    rawParams,
  };
}

export async function extractImageMetadata(file) {
  const buffer = await file.arrayBuffer();
  const png = await parsePngChunks(buffer);

  if (png && png.chunks) {
    const c = png.chunks;
    if (c.Comment || (c.Software && /NovelAI/i.test(c.Software)) || c.Description) {
      return normalizeNaiMetadata(c, { width: png.width, height: png.height, isStealth: false });
    }
    if (c.parameters) {
      return parseSdParametersText(c.parameters, { width: png.width, height: png.height });
    }
    if (c.prompt) {
      try {
        const wf = JSON.parse(c.prompt);
        const texts = [];
        for (const node of Object.values(wf)) {
          if (node && node.inputs && typeof node.inputs.text === 'string' && node.inputs.text.trim()) {
            texts.push(node.inputs.text.trim());
          }
        }
        if (texts.length) {
          return {
            sourceType: 'ComfyUI 工作流',
            positive: texts[0] || '',
            negative: texts[1] || '',
            characters: [],
            params: png.width && png.height ? { 分辨率: `${png.width} × ${png.height}` } : {},
            rawParams: {},
          };
        }
      } catch {
        // ignore invalid json
      }
    }
  }

  const stealthResult = await readStealthPngInfo(file);
  if (stealthResult && stealthResult.stealth) {
    return normalizeNaiMetadata(stealthResult.stealth, {
      width: stealthResult.width,
      height: stealthResult.height,
      isStealth: true,
    });
  }

  return {
    sourceType: 'none',
    positive: '',
    negative: '',
    characters: [],
    params: png && png.width && png.height ? { 分辨率: `${png.width} × ${png.height}` } : {},
    rawParams: {},
  };
}

// ---------------- Prompt Tokenizer, Converter & Sorter ----------------

function formatWeight(num) {
  const rounded = Math.round(num * 100) / 100;
  return Number(rounded.toFixed(2)).toString();
}

function splitTopLevelTags(text) {
  const tokens = [];
  let buf = '';
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let inNumericScope = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (!inNumericScope && /[0-9.-]/.test(ch)) {
      const m = text.slice(i).match(/^(-?\d+(?:\.\d+)?)::/);
      if (m) {
        if (buf.trim()) {
          tokens.push(buf.trim());
          buf = '';
        }
        buf += m[0];
        i += m[0].length - 1;
        inNumericScope = true;
        continue;
      }
    }

    if (inNumericScope && ch === ':' && text[i + 1] === ':') {
      buf += '::';
      i += 1;
      inNumericScope = false;
      tokens.push(buf.trim());
      buf = '';
      continue;
    }

    if (!inNumericScope) {
      if (ch === '(') parenDepth++;
      else if (ch === ')' && parenDepth > 0) parenDepth--;
      else if (ch === '{') braceDepth++;
      else if (ch === '}' && braceDepth > 0) braceDepth--;
      else if (ch === '[') bracketDepth++;
      else if (ch === ']' && bracketDepth > 0) bracketDepth--;

      if ((ch === ',' || ch === '\n') && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
        if (buf.trim()) tokens.push(buf.trim());
        buf = '';
        continue;
      }
    }

    buf += ch;
  }

  if (buf.trim()) tokens.push(buf.trim());
  return tokens;
}

function parseSingleToken(raw) {
  let s = raw.trim().replace(/^,+|,+$/g, '').trim();
  if (!s) return [];

  const naiScope = s.match(/^(-?\d+(?:\.\d+)?)::\s*([\s\S]*?)\s*::$/);
  if (naiScope) {
    const weight = parseFloat(naiScope[1]);
    const inner = naiScope[2].trim();
    if (!inner) return [];
    return inner
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)
      .map((tag) => ({ tag, weight, isNegativeWeight: weight < 0 }));
  }

  const sdWeight = s.match(/^\(([\s\S]+?):\s*(-?\d+(?:\.\d+)?)\)$/);
  if (sdWeight) {
    const inner = sdWeight[1].trim();
    const weight = parseFloat(sdWeight[2]);
    return inner
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)
      .map((tag) => ({ tag, weight, isNegativeWeight: weight < 0 }));
  }

  let weight = 1;
  while (s.startsWith('{') && s.endsWith('}') && s.length > 2) {
    weight *= 1.05;
    s = s.slice(1, -1).trim();
  }
  while (s.startsWith('[') && s.endsWith(']') && s.length > 2) {
    weight /= 1.05;
    s = s.slice(1, -1).trim();
  }
  while (s.startsWith('(') && s.endsWith(')') && s.length > 2 && !s.includes('_(')) {
    weight *= 1.1;
    s = s.slice(1, -1).trim();
  }

  s = s.replace(/::$/g, '').trim();
  if (!s) return [];

  return [{ tag: s, weight, isNegativeWeight: weight < 0 }];
}

function isNaturalSentence(tag) {
  const words = tag.trim().split(/\s+/);
  return words.length >= 6 || /[.!?。！？]$/.test(tag.trim());
}

function normalizeTagCase(tag) {
  if (isNaturalSentence(tag)) return tag.trim();
  return tag.trim().toLowerCase().replace(/\s+/g, ' ');
}

function isArtistTag(tag) {
  const lower = tag.toLowerCase().trim();
  if (lower.startsWith('artist:') || lower.startsWith('artist ')) return true;
  if (/^by\s+[a-z0-9_()\-.\s]{2,40}$/i.test(lower) && !/^by\s+(the|a|an|her|his|my)\b/.test(lower)) {
    return true;
  }
  return false;
}

function normalizeArtistTag(tag) {
  const clean = tag.trim().toLowerCase();
  if (clean.startsWith('artist:')) return `artist:${clean.slice('artist:'.length).trim()}`;
  if (clean.startsWith('by ')) return `artist:${clean.slice(3).trim().replace(/\s+/g, '_')}`;
  return clean;
}

function classifyPositiveTag(tag) {
  const t = tag.toLowerCase();
  if (isNaturalSentence(tag)) return 8;
  if (/^(\d+\+?(girl|girls|boy|boys|other|others)|solo|solo focus|multiple girls|multiple boys|couple|1girl|1boy)$/.test(t)) return 0;
  if (
    /^year \d{4}$/.test(t) ||
    /(best quality|amazing quality|very aesthetic|aesthetic|masterpiece|absurdres|no text|watermark|nsfw|uncensored|censored|transparent background|background dataset|no humans|official style|anime style|sketch|monochrome|greyscale)/.test(t)
  ) return 7;
  if (
    /(cowboy shot|upper body|lower body|full body|portrait|close-up|dutch angle|from above|from below|from behind|from side|pov|wide shot|depth of field|foreshortening|looking back|profile|fish-eye|fisheye|cinematic angle)/.test(t)
  ) return 5;
  if (
    /(ahegao|tongue|rolling eyes|cross-eyed|orgasm|saliva|drool|smile|grin|blush|open mouth|closed mouth|parted lips|frown|angry|crying|tears|looking at viewer|looking away|looking up|looking down|eyebrow|wink|expression|smirk|seductive|erotic|embarrassed|flustered|heart-shaped pupils)/.test(t)
  ) return 3;
  if (
    /(bikini|swimsuit|dress|skirt|shirt|blouse|jacket|coat|hoodie|sweater|pants|jeans|shorts|uniform|kimono|maid|lingerie|underwear|panties|bra|stockings|thighhighs|socks|heels|shoes|boots|hat|cap|ribbon|hair ornament|hairpin|choker|necklace|earrings|bracelet|ring|gloves|glasses|scarf|tie|bow|pearl|jewelry|cape|armor)/.test(t)
  ) return 2;
  if (
    /(standing|sitting|squatting|kneeling|lying|on back|on stomach|legs spread|spread legs|crossed legs|peace sign|double peace|hands up|arms up|hand on|holding|hugging|kissing|pointing|running|jumping|walking|dancing|reaching|leaning|source#|target#|mutual#|wet|sweat|body fluids|cum|steaming)/.test(t)
  ) return 4;
  if (
    /(background|indoors|outdoors|bedroom|classroom|street|city|forest|beach|ocean|sky|cloud|sunset|night|moon|star|sunlight|moonlight|lighting|backlight|rim light|shadow|bokeh|floating hearts|heart|petals|sparkle|glow|fog|rain|snow|fire|smoke|window|bed|chair|sofa|gradient)/.test(t)
  ) return 6;
  if (
    /(hair|bangs|ponytail|twintails|braid|bun|eyes|pupils|ears|tail|wings|horns|skin|tan|freckles|makeup|lipstick|eyeshadow|nails|breasts|cleavage|nipples|areolae|thighs|hips|waist|ass|abs|curvy|voluptuous|plump|petite|muscular|tall|short|elf|catgirl|fox|bunny|demon|angel)/.test(t)
  ) return 1;
  return 4;
}

function formatWeightedToken(tag, weight) {
  if (Math.abs(weight - 1) < 0.01) return tag;
  return `${formatWeight(weight)}::${tag}::`;
}

export function parseRawTextInput(rawText) {
  const text = (rawText || '').trim();
  if (!text) return { positive: '', negative: '', characters: [], params: {}, rawParams: {} };

  if (/\nNegative prompt:/i.test(text) || /\nSteps:\s*\d+/i.test(text)) {
    return parseSdParametersText(text);
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      return normalizeNaiMetadata(JSON.parse(text));
    } catch {
      // fall through
    }
  }
  if (text.includes(' | ')) {
    const parts = text.split(/\s*\|\s*/).filter(Boolean);
    return {
      positive: parts[0] || '',
      negative: '',
      characters: parts.slice(1).map((p, i) => ({ index: i + 1, positive: p, negative: '' })),
      params: {},
      rawParams: {},
    };
  }
  return { positive: text, negative: '', characters: [], params: {}, rawParams: {} };
}

export function convertPromptData(input, options = {}) {
  const {
    targetModel = 'v4.5',
    artistScale = 1,
    moveNegWeightsToUc = false,
    dedupeTags = true,
    cleanSdFiller = true,
    autoSort = true,
    appendQuality = false,
  } = options;

  const warnings = [];
  let rawPos = (input.positive || '').trim();
  const rawNeg = (input.negative || '').trim();

  let textRenderBlock = '';
  const textBlockMatch = rawPos.match(/(?:^|\n)(Text:\s*[\s\S]+)$/);
  if (textBlockMatch) {
    textRenderBlock = textBlockMatch[1].trim();
    rawPos = rawPos.slice(0, textBlockMatch.index).trim();
  }

  const parsedItems = splitTopLevelTags(rawPos).flatMap(parseSingleToken);
  const artists = [];
  const positives = [];
  const negWeightBuckets = new Map();
  const movedToUc = [];
  const seenArtists = new Set();
  const seenPos = new Set();
  let removedCount = 0;

  for (const item of parsedItems) {
    const normTag = normalizeTagCase(item.tag);
    if (!normTag) continue;

    if (item.isNegativeWeight) {
      if (moveNegWeightsToUc) {
        movedToUc.push(normTag);
      } else {
        const wKey = formatWeight(item.weight);
        if (!negWeightBuckets.has(wKey)) negWeightBuckets.set(wKey, []);
        const list = negWeightBuckets.get(wKey);
        if (!list.includes(normTag)) list.push(normTag);
      }
      continue;
    }

    if (isArtistTag(normTag)) {
      const artistNorm = normalizeArtistTag(normTag);
      if (dedupeTags && seenArtists.has(artistNorm)) {
        removedCount++;
        continue;
      }
      seenArtists.add(artistNorm);
      artists.push({ tag: artistNorm, weight: Math.max(0.1, item.weight * artistScale) });
      continue;
    }

    if (cleanSdFiller && SD_FILLER_TAGS.has(normTag)) {
      removedCount++;
      continue;
    }

    const canonical = SYNONYM_CANONICAL[normTag] || normTag;
    if (dedupeTags && (seenPos.has(normTag) || seenPos.has(canonical))) {
      removedCount++;
      continue;
    }
    seenPos.add(normTag);
    seenPos.add(canonical);

    positives.push({
      tag: normTag,
      weight: item.weight,
      bucket: classifyPositiveTag(normTag),
      order: positives.length,
    });
  }

  if (appendQuality) {
    for (const qt of ['best quality', 'very aesthetic', 'absurdres']) {
      if (!seenPos.has(qt)) {
        seenPos.add(qt);
        positives.push({ tag: qt, weight: 1, bucket: 7, order: positives.length });
      }
    }
  }

  if (autoSort) {
    positives.sort((a, b) => (a.bucket !== b.bucket ? a.bucket - b.bucket : a.order - b.order));
  }

  const artistStr = artists.map((a) => formatWeightedToken(a.tag, a.weight)).join(', ');
  const qualityOnlyStr = positives
    .filter((p) => p.bucket === 7)
    .map((p) => formatWeightedToken(p.tag, p.weight))
    .join(', ');

  const posParts = positives.map((p) => formatWeightedToken(p.tag, p.weight));
  for (const [wKey, tags] of negWeightBuckets.entries()) {
    posParts.push(`${wKey}::${tags.join(', ')}::`);
  }
  let positiveStr = posParts.join(', ');
  if (textRenderBlock) {
    positiveStr = positiveStr ? `${positiveStr}\n${textRenderBlock}` : textRenderBlock;
  }

  const ucSeen = new Set();
  const ucFormatted = [];
  for (const u of splitTopLevelTags(rawNeg).flatMap(parseSingleToken)) {
    const nt = normalizeTagCase(u.tag);
    if (!nt || ucSeen.has(nt)) continue;
    ucSeen.add(nt);
    ucFormatted.push(formatWeightedToken(nt, Math.abs(u.weight)));
  }
  for (const m of movedToUc) {
    if (!ucSeen.has(m)) {
      ucSeen.add(m);
      ucFormatted.push(m);
    }
  }
  const negativeStr = ucFormatted.join(', ');

  const characters = (input.characters || []).map((c) => ({
    index: c.index,
    positive: splitTopLevelTags(c.positive || '')
      .flatMap(parseSingleToken)
      .map((x) => formatWeightedToken(normalizeTagCase(x.tag), x.weight))
      .join(', '),
    negative: splitTopLevelTags(c.negative || '')
      .flatMap(parseSingleToken)
      .map((x) => formatWeightedToken(normalizeTagCase(x.tag), Math.abs(x.weight)))
      .join(', '),
  }));

  const fullPositiveStr = [artistStr, positiveStr].filter(Boolean).join(', ');
  if (targetModel === 'v4.5') {
    if (/[\u3040-\u30ff\u4e00-\u9fff]/.test(fullPositiveStr.replace(textRenderBlock, ''))) {
      warnings.push({ level: 'warn', text: '检测到中日文字符：NAI V4.5 对中文/日文支持较弱，建议改为英文或切换 V5。' });
    }
    if (seenPos.has('transparent background')) {
      warnings.push({ level: 'warn', text: 'transparent background 为 V5 新增标签，在 V4.5 中可能不生效。' });
    }
    if (textRenderBlock && textRenderBlock.length - 5 > 118) {
      warnings.push({ level: 'warn', text: 'Text: 文本超过 118 字符，V4.5 可能会截断。' });
    }
  }

  return {
    targetModel,
    baibaiModelId: targetModel === 'v5' ? 'nai-diffusion-5-full' : 'nai-diffusion-4-5-full',
    artistStr,
    qualityOnlyStr,
    positiveStr,
    negativeStr,
    fullPositiveStr,
    firstArtistName: artists[0] ? artists[0].tag.replace(/^artist:/, '') : '',
    characters,
    params: input.params || {},
    rawParams: input.rawParams || {},
    stats: {
      artistCount: artists.length,
      posCount: positives.length,
      ucCount: ucFormatted.length,
      removedCount,
    },
    warnings,
    defaultUc: targetModel === 'v5' ? DEFAULT_UC_V5 : DEFAULT_UC_V45,
  };
}
