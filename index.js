import { extractImageMetadata, parseRawTextInput, convertPromptData } from './parser.js';

const EXTENSION_ID = 'st-nai-tag-studio';
const BAIBAI_KEY = 'baibai_image';
const ARTIST_PREVIEW_FOLDER = '柏宝绘_画师串';
const PREVIEW_MAX_EDGE = 512;

const PARAM_SUBTITLES = {
  Scale: '提示词相关性',
  Rescale: '相关性调整',
  种子: '0 = 每次随机',
  'Variety Boost': '画面多样性,按尺寸自动计算',
};

const PARAM_ORDER = ['采样器', '噪声表', '步数', 'Scale', 'Rescale', '种子', 'Variety Boost', '分辨率', '来源模型'];

const state = {
  targetModel: 'v4.5',
  artistScale: 1,
  moveNegWeightsToUc: false,
  dedupeTags: true,
  cleanSdFiller: true,
  autoSort: true,
  appendQuality: false,
  parsedSource: { positive: '', negative: '', characters: [], params: {}, rawParams: {} },
  lastResult: null,
  previewUrl: null,
  importedFile: null,
  fileName: '',
};

function getSTContext() {
  return window.SillyTavern && typeof window.SillyTavern.getContext === 'function'
    ? window.SillyTavern.getContext()
    : null;
}

function notify(msg, type = 'info') {
  if (window.toastr && typeof window.toastr[type] === 'function') {
    window.toastr[type](msg, 'NAI 串工坊');
  } else {
    console.log(`[NAI 串工坊] ${msg}`);
  }
}

async function copyText(text, badgeEl, toastMsg = '已复制') {
  const value = (text || '').trim();
  if (!value) {
    notify('当前栏位为空', 'warning');
    return false;
  }

  let ok = false;
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(value);
      ok = true;
    } catch {
      ok = false;
    }
  }
  if (!ok) {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, value.length);
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    document.body.removeChild(ta);
  }

  if (ok) {
    notify(toastMsg, 'success');
    if (badgeEl) {
      const orig = badgeEl.dataset.orig || badgeEl.textContent;
      badgeEl.dataset.orig = orig;
      badgeEl.textContent = '已复制 ✓';
      badgeEl.classList.add('copied');
      setTimeout(() => {
        badgeEl.textContent = orig;
        badgeEl.classList.remove('copied');
      }, 1200);
    }
  } else {
    notify('复制失败，请长按文本框手动复制', 'error');
  }
  return ok;
}

// ---------------- 柏宝绘 (ST-BaiBai-Image) 一键写入 + 封面上传 ----------------

function getBaiBaiSettings() {
  const ctx = getSTContext();
  if (!ctx || !ctx.extensionSettings) return null;
  const bb = ctx.extensionSettings[BAIBAI_KEY];
  if (!bb || typeof bb !== 'object' || !bb.nai) return null;
  return { ctx, bb };
}

function getActiveBaiBaiPlan(bb) {
  const plans = Array.isArray(bb.nai.plans) ? bb.nai.plans : [];
  if (!plans.length) return null;
  return plans.find((p) => p.id === bb.nai.activePlanId) || plans[0];
}

async function makeJpegThumbnailBase64(file, maxEdge = PREVIEW_MAX_EDGE) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('封面图读取失败'));
      el.src = url;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    const scale = Math.min(1, maxEdge / Math.max(w, h));
    const tw = Math.max(1, Math.round(w * scale));
    const th = Math.max(1, Math.round(h * scale));

    const canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    const ctx2d = canvas.getContext('2d');
    ctx2d.fillStyle = '#000';
    ctx2d.fillRect(0, 0, tw, th);
    ctx2d.drawImage(img, 0, 0, tw, th);

    const dataUrl = canvas.toDataURL('image/jpeg', 0.86);
    const comma = dataUrl.indexOf(',');
    return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function uploadArtistCoverToST(ctx, presetId, file) {
  if (!file || !ctx || typeof ctx.getRequestHeaders !== 'function') return '';
  const base64 = await makeJpegThumbnailBase64(file, PREVIEW_MAX_EDGE);
  const res = await fetch('/api/images/upload', {
    method: 'POST',
    headers: ctx.getRequestHeaders(),
    body: JSON.stringify({
      image: base64,
      format: 'jpg',
      ch_name: ARTIST_PREVIEW_FOLDER,
      filename: presetId,
    }),
  });
  if (!res.ok) {
    throw new Error(`封面上传失败 (${res.status})`);
  }
  const data = await res.json();
  return typeof data.path === 'string' ? data.path : '';
}

async function writeArtistToBaiBai(artistNameInput, artistPrompt, qualityPrompt, negativePrompt, activateInPlan) {
  const found = getBaiBaiSettings();
  if (!found) {
    notify('未检测到柏宝绘（ST-BaiBai-Image）配置，请确认已安装并打开过一次柏宝绘设置', 'error');
    return null;
  }
  const { ctx, bb } = found;
  if (!Array.isArray(bb.nai.artistPresets)) bb.nai.artistPresets = [];

  const cleanPrompt = (artistPrompt || '').trim();
  const cleanQuality = (qualityPrompt || '').trim();
  const cleanNeg = (negativePrompt || '').trim();
  if (!cleanPrompt && !cleanQuality && !cleanNeg) {
    notify('画师串、质量词和反提示词均为空，未写入', 'warning');
    return null;
  }

  const name =
    (artistNameInput || '').trim() ||
    (state.lastResult && state.lastResult.firstArtistName) ||
    (state.fileName ? state.fileName.replace(/\.[^.]+$/, '') : '') ||
    `导入画风_${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;

  const id = `art_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
  let previewPath = '';
  let coverWarning = '';

  if (state.importedFile) {
    try {
      previewPath = await uploadArtistCoverToST(ctx, id, state.importedFile);
    } catch (err) {
      coverWarning = err && err.message ? err.message : '封面上传失败';
    }
  }

  const preset = {
    id,
    name,
    prompt: cleanPrompt,
    quality: cleanQuality,
    negative: cleanNeg,
    ...(previewPath ? { previewPath } : {}),
  };

  bb.nai.artistPresets.push(preset);

  if (typeof ctx.saveSettingsDebounced === 'function') {
    ctx.saveSettingsDebounced();
  }
  return { preset, hasCover: !!previewPath, coverWarning };
}

function createNewBaiBaiPlan(result, planNameInput, artistId = '') {
  const found = getBaiBaiSettings();
  if (!found) {
    notify('未检测到柏宝绘（ST-BaiBai-Image）配置', 'error');
    return null;
  }
  const { ctx, bb } = found;
  if (!Array.isArray(bb.nai.plans)) bb.nai.plans = [];
  const basePlan = getActiveBaiBaiPlan(bb);

  const rp = result.rawParams || {};
  const modelTag = result.targetModel === 'v5' ? 'V5' : 'V4.5';
  const baseName =
    (planNameInput || '').trim() ||
    (result.firstArtistName ? `${result.firstArtistName} (${modelTag})` : '') ||
    (state.fileName ? `${state.fileName.replace(/\.[^.]+$/, '')} (${modelTag})` : '') ||
    `导入方案_${modelTag}_${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;

  const newPlan = {
    id: `nplan_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
    name: baseName,
    endpointId: (basePlan && basePlan.endpointId) || 'nep_official',
    promptSetId: (basePlan && basePlan.promptSetId) || 'builtin_nai',
    model: result.baibaiModelId,
    artistId: artistId || (basePlan && basePlan.artistId) || '',
    qualityTags: '',
    undesiredContent: '',
    sampler: rp.sampler || (basePlan && basePlan.sampler) || 'k_euler',
    steps: Number.isFinite(rp.steps) && rp.steps > 0 ? rp.steps : (basePlan && basePlan.steps) || 28,
    scale: Number.isFinite(rp.scale) && rp.scale >= 0 ? rp.scale : (basePlan && basePlan.scale) ?? 5.5,
    cfgRescale:
      Number.isFinite(rp.cfgRescale) && rp.cfgRescale >= 0
        ? rp.cfgRescale
        : (basePlan && basePlan.cfgRescale) ?? 0,
    noiseSchedule: rp.noiseSchedule || (basePlan && basePlan.noiseSchedule) || 'karras',
    // 导入时种子默认设为 0（每次随机）
    seed: 0,
    varietyBoost:
      typeof rp.varietyBoost === 'boolean'
        ? rp.varietyBoost
        : basePlan && typeof basePlan.varietyBoost === 'boolean'
          ? basePlan.varietyBoost
          : true,
    normalizeRefStrength:
      basePlan && typeof basePlan.normalizeRefStrength === 'boolean' ? basePlan.normalizeRefStrength : true,
    vibeIds: [],
    usePreciseRefs:
      basePlan && typeof basePlan.usePreciseRefs === 'boolean' ? basePlan.usePreciseRefs : true,
    naturalLanguage:
      result.targetModel === 'v5'
        ? basePlan && typeof basePlan.naturalLanguage === 'boolean'
          ? basePlan.naturalLanguage
          : true
        : false,
    orientationLock: (basePlan && basePlan.orientationLock) || 'auto',
    castMode: (basePlan && basePlan.castMode) || 'auto',
    portraitSize: (basePlan && basePlan.portraitSize) || { width: 832, height: 1216 },
    landscapeSize: (basePlan && basePlan.landscapeSize) || { width: 1216, height: 832 },
  };

  bb.nai.plans.push(newPlan);
  bb.nai.activePlanId = newPlan.id;

  if (typeof ctx.saveSettingsDebounced === 'function') {
    ctx.saveSettingsDebounced();
  }
  return newPlan;
}

// ---------------- UI Builder ----------------

function buildHtml() {
  return `
  <div id="${EXTENSION_ID}" class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>NAI 串工坊 (V4.5 / V5 · 柏宝绘配套)</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="nts-root">
        <div class="nts-bar">
          <span class="nts-pill">本地解析 · 支持隐写信息</span>
          <div class="nts-seg" role="tablist">
            <button type="button" class="active" data-nts-model="v4.5">V4.5</button>
            <button type="button" data-nts-model="v5">V5</button>
          </div>
        </div>

        <input id="ntsFileInput" type="file" accept="image/*" class="nts-hidden" />
        <button type="button" id="ntsBtnImport" class="nts-import-btn">
          <i class="fa-solid fa-image"></i>
          <div>
            <div>导入原图</div>
            <div class="nts-import-sub">可选相册或文件（推荐未压缩 PNG）</div>
          </div>
        </button>

        <div id="ntsPreview" class="nts-preview nts-hidden">
          <img id="ntsPreviewImg" alt="preview" />
          <div class="nts-preview-info">
            <div id="ntsPreviewName" class="nts-preview-name"></div>
            <div id="ntsPreviewMeta" class="nts-preview-meta"></div>
          </div>
          <button type="button" id="ntsClearImg" class="nts-btn">移除</button>
        </div>

        <textarea id="ntsRawInput" class="nts-textarea" rows="3" placeholder="或直接粘贴提示词串（支持 NAI V4.5/V5、V3 {}、SD (tag:1.5) 混写）…"></textarea>

        <div class="nts-row">
          <label class="nts-chip"><input type="checkbox" id="ntsChkSort" checked />智能排序</label>
          <label class="nts-chip"><input type="checkbox" id="ntsChkDedupe" checked />去重清理</label>
          <label class="nts-chip"><input type="checkbox" id="ntsChkCleanSd" checked />清SD废词</label>
          <label class="nts-chip"><input type="checkbox" id="ntsChkMoveNeg" />负权转反词</label>
          <label class="nts-chip"><input type="checkbox" id="ntsChkQuality" />补画质词</label>
          <button type="button" id="ntsBtnClear" class="nts-btn" style="margin-left:auto;">清空</button>
        </div>

        <div id="ntsNotices" class="nts-hidden"></div>

        <!-- 柏宝绘一键写入卡片 -->
        <div class="nts-card">
          <div class="nts-card-head">
            <span class="nts-card-title">柏宝绘一键写入</span>
            <button type="button" id="ntsReloadPage" class="nts-btn">刷新同步界面</button>
          </div>
          <div id="ntsBaiBaiStatus" class="nts-baibai-status">正在检测柏宝绘状态…</div>
          <input id="ntsArtistName" class="nts-input" type="text" placeholder="名称（留空则自动用首位画师名或图片名，同时用于画师串/新方案）" />
          <div class="nts-row">
            <button type="button" id="ntsWriteAll" class="nts-btn baibai">导入画师库 + 新建方案并启用</button>
          </div>
          <div class="nts-row">
            <button type="button" id="ntsWriteArtist" class="nts-btn" style="flex:1;">仅导入画师串库（不启用）</button>
            <button type="button" id="ntsWriteParams" class="nts-btn" style="flex:1;">仅新建方案并启用</button>
          </div>
        </div>

        <!-- 1. 画师串 -->
        <div class="nts-card">
          <div class="nts-card-head">
            <span class="nts-card-title">1. 画师串 <span id="ntsArtistBadge" class="nts-pill">0 位</span></span>
            <button type="button" id="ntsCopyArtist" class="nts-btn primary">复制画师串</button>
          </div>
          <div class="nts-row">
            <span style="font-size:11.5px;opacity:0.7;">权重缩放:</span>
            <button type="button" class="nts-btn" data-nts-scale="1">原值</button>
            <button type="button" class="nts-btn" data-nts-scale="0.85">×0.85</button>
            <button type="button" class="nts-btn" data-nts-scale="0.75">×0.75</button>
            <button type="button" class="nts-btn" data-nts-scale="1.1">×1.1</button>
          </div>
          <textarea id="ntsArtistOut" class="nts-textarea" rows="2" placeholder="转换后的画师串"></textarea>
        </div>

        <!-- 2. 正提示词 -->
        <div class="nts-card">
          <div class="nts-card-head">
            <span class="nts-card-title">2. 正提示词 <span id="ntsPosBadge" class="nts-pill">0 词</span></span>
            <div class="nts-row">
              <button type="button" id="ntsCopyFull" class="nts-btn">复制完整正词</button>
              <button type="button" id="ntsCopyPos" class="nts-btn primary">复制正词</button>
            </div>
          </div>
          <textarea id="ntsPosOut" class="nts-textarea" rows="4" placeholder="排序后的正提示词"></textarea>
        </div>

        <!-- 3. 反提示词 -->
        <div class="nts-card">
          <div class="nts-card-head">
            <span class="nts-card-title">3. 反提示词 (UC) <span id="ntsUcBadge" class="nts-pill">0 词</span></span>
            <div class="nts-row">
              <button type="button" id="ntsFillUc" class="nts-btn">填入默认</button>
              <button type="button" id="ntsCopyUc" class="nts-btn primary">复制反词</button>
            </div>
          </div>
          <textarea id="ntsUcOut" class="nts-textarea" rows="2" placeholder="反提示词 (UC)"></textarea>
        </div>

        <!-- 4. 采样参数 -->
        <div class="nts-card">
          <div class="nts-card-head">
            <span class="nts-card-title">4. 采样 <span id="ntsParamsBadge" class="nts-pill">无参数</span></span>
            <button type="button" id="ntsCopyParams" class="nts-btn primary">复制全部参数</button>
          </div>
          <div id="ntsParamsList" class="nts-params-list nts-hidden"></div>
          <div id="ntsParamsEmpty" style="font-size:12px;opacity:0.6;text-align:center;padding:4px 0;">导入带元数据的原图后自动展示采样参数，每项均可单独点击复制</div>
        </div>
      </div>
    </div>
  </div>`;
}

function initExtensionUI() {
  const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
  if (!container || document.getElementById(EXTENSION_ID)) return;

  container.insertAdjacentHTML('beforeend', buildHtml());

  const root = document.getElementById(EXTENSION_ID);
  const $ = (sel) => root.querySelector(sel);
  const $$ = (sel) => root.querySelectorAll(sel);

  const fileInput = $('#ntsFileInput');
  const btnImport = $('#ntsBtnImport');
  const preview = $('#ntsPreview');
  const previewImg = $('#ntsPreviewImg');
  const previewName = $('#ntsPreviewName');
  const previewMeta = $('#ntsPreviewMeta');
  const rawInput = $('#ntsRawInput');
  const notices = $('#ntsNotices');
  const baibaiStatus = $('#ntsBaiBaiStatus');
  const artistNameInput = $('#ntsArtistName');
  const artistOut = $('#ntsArtistOut');
  const artistBadge = $('#ntsArtistBadge');
  const posOut = $('#ntsPosOut');
  const posBadge = $('#ntsPosBadge');
  const ucOut = $('#ntsUcOut');
  const ucBadge = $('#ntsUcBadge');
  const paramsList = $('#ntsParamsList');
  const paramsEmpty = $('#ntsParamsEmpty');
  const paramsBadge = $('#ntsParamsBadge');

  function refreshBaiBaiStatus() {
    const found = getBaiBaiSettings();
    if (!found) {
      baibaiStatus.textContent = '未检测到柏宝绘配置（仍可正常解析原图与单项复制）';
      baibaiStatus.classList.add('missing');
      return;
    }
    const plan = getActiveBaiBaiPlan(found.bb);
    const count = Array.isArray(found.bb.nai.artistPresets) ? found.bb.nai.artistPresets.length : 0;
    baibaiStatus.classList.remove('missing');
    baibaiStatus.textContent = `已连接柏宝绘 · 当前方案「${plan ? plan.name : '默认'}」· 画师库 ${count} 条`;
  }

  function render() {
    const result = convertPromptData(state.parsedSource, {
      targetModel: state.targetModel,
      artistScale: state.artistScale,
      moveNegWeightsToUc: state.moveNegWeightsToUc,
      dedupeTags: state.dedupeTags,
      cleanSdFiller: state.cleanSdFiller,
      autoSort: state.autoSort,
      appendQuality: state.appendQuality,
    });
    state.lastResult = result;

    notices.innerHTML = '';
    if (result.warnings.length) {
      notices.classList.remove('nts-hidden');
      for (const w of result.warnings) {
        const div = document.createElement('div');
        div.className = 'nts-notice';
        div.textContent = w.text;
        notices.appendChild(div);
      }
    } else {
      notices.classList.add('nts-hidden');
    }

    artistOut.value = result.artistStr;
    artistBadge.textContent = `${result.stats.artistCount} 位`;

    posOut.value = result.positiveStr;
    posBadge.textContent = `${result.stats.posCount} 词`;

    ucOut.value = result.negativeStr;
    ucBadge.textContent = `${result.stats.ucCount} 词`;

    const entries = Object.entries(result.params || {}).sort((a, b) => {
      const ia = PARAM_ORDER.indexOf(a[0]);
      const ib = PARAM_ORDER.indexOf(b[0]);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });

    paramsList.innerHTML = '';
    if (entries.length) {
      paramsList.classList.remove('nts-hidden');
      paramsEmpty.classList.add('nts-hidden');
      paramsBadge.textContent = `${entries.length} 项`;

      for (const [k, v] of entries) {
        const row = document.createElement('div');
        row.className = 'nts-param-row';

        const left = document.createElement('div');
        left.className = 'nts-param-left';
        const kEl = document.createElement('div');
        kEl.className = 'nts-param-key';
        kEl.textContent = k;
        left.appendChild(kEl);
        if (PARAM_SUBTITLES[k]) {
          const subEl = document.createElement('div');
          subEl.className = 'nts-param-sub';
          subEl.textContent = PARAM_SUBTITLES[k];
          left.appendChild(subEl);
        }

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'nts-param-btn';

        if (k === 'Variety Boost') {
          const isOn = v === '开' || v === true;
          const chk = document.createElement('span');
          chk.className = `nts-check ${isOn ? 'on' : ''}`;
          chk.textContent = isOn ? '✓' : '';
          const tag = document.createElement('span');
          tag.className = 'nts-copy-tag';
          tag.textContent = '复制';
          btn.append(chk, tag);
          btn.addEventListener('click', () => copyText(`${k}: ${isOn ? '开' : '关'}`, tag, `已复制 ${k}`));
        } else {
          const copyVal = k === '噪声表' ? String(v).replace(/\(推荐\)$/, '') : String(v);
          const valEl = document.createElement('span');
          valEl.className = 'nts-param-val';
          valEl.textContent = String(v);
          const tag = document.createElement('span');
          tag.className = 'nts-copy-tag';
          tag.textContent = '复制';
          btn.append(valEl, tag);
          btn.addEventListener('click', () => copyText(copyVal, tag, `已复制 ${k}：${copyVal}`));
        }

        row.append(left, btn);
        paramsList.appendChild(row);
      }
    } else {
      paramsList.classList.add('nts-hidden');
      paramsEmpty.classList.remove('nts-hidden');
      paramsBadge.textContent = '无参数';
    }

    refreshBaiBaiStatus();
  }

  // Model toggle
  $$('[data-nts-model]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.targetModel = btn.dataset.ntsModel;
      $$('[data-nts-model]').forEach((b) => b.classList.toggle('active', b === btn));
      render();
    });
  });

  // Artist scale
  $$('[data-nts-scale]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.artistScale = parseFloat(btn.dataset.ntsScale);
      render();
    });
  });

  // Single image import
  btnImport.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;

    state.importedFile = file;
    state.fileName = file.name;
    if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
    state.previewUrl = URL.createObjectURL(file);
    previewImg.src = state.previewUrl;
    previewName.textContent = file.name;
    previewMeta.textContent = '正在解析原图元数据…';
    preview.classList.remove('nts-hidden');

    try {
      const meta = await extractImageMetadata(file);
      if (meta.sourceType === 'none') {
        previewMeta.textContent = '未检测到元数据（仍可作为封面图使用）';
        notify('未检测到原图元数据，请选未压缩 PNG（当前图仍可作为封面）', 'warning');
        return;
      }
      state.parsedSource = {
        positive: meta.positive,
        negative: meta.negative,
        characters: meta.characters,
        params: meta.params,
        rawParams: meta.rawParams || {},
      };
      rawInput.value = meta.positive;
      previewMeta.textContent = `已提取：${meta.sourceType}（写入柏宝绘时自动带封面）`;
      render();
      notify(`已提取 ${meta.sourceType}`, 'success');
    } catch (err) {
      previewMeta.textContent = `解析失败：${err.message || '未知错误'}`;
    }
  });

  $('#ntsClearImg').addEventListener('click', () => {
    if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
    state.previewUrl = null;
    state.importedFile = null;
    state.fileName = '';
    preview.classList.add('nts-hidden');
  });

  rawInput.addEventListener('input', () => {
    const parsed = parseRawTextInput(rawInput.value);
    state.parsedSource = {
      positive: parsed.positive,
      negative: parsed.negative || state.parsedSource.negative,
      characters: parsed.characters.length ? parsed.characters : state.parsedSource.characters,
      params: Object.keys(parsed.params).length ? parsed.params : state.parsedSource.params,
      rawParams: Object.keys(parsed.rawParams || {}).length ? parsed.rawParams : state.parsedSource.rawParams,
    };
    if (!rawInput.value.trim()) {
      state.parsedSource = { positive: '', negative: '', characters: [], params: {}, rawParams: {} };
    }
    render();
  });

  $('#ntsBtnClear').addEventListener('click', () => {
    rawInput.value = '';
    artistNameInput.value = '';
    if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
    state.previewUrl = null;
    state.importedFile = null;
    state.fileName = '';
    state.parsedSource = { positive: '', negative: '', characters: [], params: {}, rawParams: {} };
    preview.classList.add('nts-hidden');
    render();
  });

  [
    ['#ntsChkSort', 'autoSort'],
    ['#ntsChkDedupe', 'dedupeTags'],
    ['#ntsChkCleanSd', 'cleanSdFiller'],
    ['#ntsChkMoveNeg', 'moveNegWeightsToUc'],
    ['#ntsChkQuality', 'appendQuality'],
  ].forEach(([sel, key]) => {
    $(sel).addEventListener('change', (e) => {
      state[key] = e.target.checked;
      render();
    });
  });

  // Copy buttons
  $('#ntsCopyArtist').addEventListener('click', (e) => copyText(artistOut.value, e.currentTarget, '已复制画师串'));
  $('#ntsCopyPos').addEventListener('click', (e) => copyText(posOut.value, e.currentTarget, '已复制正提示词'));
  $('#ntsCopyFull').addEventListener('click', (e) => {
    const combined = [artistOut.value.trim(), posOut.value.trim()].filter(Boolean).join(', ');
    copyText(combined, e.currentTarget, '已复制完整正提示词');
  });
  $('#ntsCopyUc').addEventListener('click', (e) => copyText(ucOut.value, e.currentTarget, '已复制反提示词'));
  $('#ntsFillUc').addEventListener('click', () => {
    if (!state.lastResult) return;
    state.parsedSource.negative = state.lastResult.defaultUc;
    render();
  });
  $('#ntsCopyParams').addEventListener('click', (e) => {
    const entries = Object.entries((state.lastResult && state.lastResult.params) || {});
    copyText(entries.map(([k, v]) => `${k}: ${v}`).join('\n'), e.currentTarget, '已复制全部参数');
  });

  // 柏宝绘一键写入 buttons
  $('#ntsWriteArtist').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await writeArtistToBaiBai(
        artistNameInput.value,
        artistOut.value,
        state.lastResult ? state.lastResult.qualityOnlyStr : '',
        ucOut.value
      );
      if (res) {
        refreshBaiBaiStatus();
        const coverTip = res.hasCover ? '（含封面图）' : res.coverWarning ? `（封面未上传：${res.coverWarning}）` : '';
        notify(`已导入柏宝绘画师库「${res.preset.name}」${coverTip}，未改动现有方案`, 'success');
      }
    } finally {
      btn.disabled = false;
    }
  });

  $('#ntsWriteParams').addEventListener('click', () => {
    if (!state.lastResult) return;
    const plan = createNewBaiBaiPlan(state.lastResult, artistNameInput.value, '');
    if (plan) {
      refreshBaiBaiStatus();
      notify(`已新建并启用柏宝绘方案「${plan.name}」（种子默认 0，未改动原方案）`, 'success');
    }
  });

  $('#ntsWriteAll').addEventListener('click', async (e) => {
    if (!state.lastResult) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const artRes = await writeArtistToBaiBai(
        artistNameInput.value,
        artistOut.value,
        state.lastResult.qualityOnlyStr,
        ucOut.value
      );
      const newArtistId = artRes && artRes.preset ? artRes.preset.id : '';
      const plan = createNewBaiBaiPlan(state.lastResult, artistNameInput.value, newArtistId);
      if (artRes || plan) {
        refreshBaiBaiStatus();
        const coverTip = artRes && artRes.hasCover ? '含封面图，' : '';
        notify(`已导入画师库并新建启用方案「${plan ? plan.name : ''}」（${coverTip}种子默认 0，未改动原方案）！点「刷新同步界面」生效`, 'success');
      }
    } finally {
      btn.disabled = false;
    }
  });

  $('#ntsReloadPage').addEventListener('click', () => {
    window.location.reload();
  });

  render();
}

// Wait for SillyTavern DOM ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => setTimeout(initExtensionUI, 600));
} else {
  setTimeout(initExtensionUI, 600);
}
