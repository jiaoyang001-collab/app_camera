// Adapted from miniprogram-1.zip/utils/marker-detect.js (version 5).
/**
 * marker-detect.v4.js —— marker 检测算法（v4，Python 版 marker_detect_v4.py 的 JS 对拷）
 * ============================================================================
 *
 * 这是什么
 * ----------------------------------------------------------------------------
 * 独立于小程序的离线分析版本。**不修改 miniprogram-1/utils/marker-detect.js。**
 * 算法上与 `lib/marker_detect_v4.py` 逐条对齐：阈值表、函数划分、判决顺序、notes
 * 字符串全部同名同义。两份文件互相是对方的参照实现；改算法时请两边同步。
 *
 * 与 v2（marker-detect.v2.js）的关系
 * ----------------------------------------------------------------------------
 * 结构沿用 v2 的契约（Frame 输入 / 对象式传参 / 随实例 Scratch / decidePhase 纯函数 /
 * 三段式输出 / 本模块给 status），在算法上做了三轮实质改动：
 *
 *   R11（缝 = 彩度事件）
 *     · 缝的「座位」从亮度段改成**彩度谷**：亮度剖面在缝上只有 1~16 的对比，
 *       而彩度上有 50~123。旧门（L ≥ 0.86·vWhite 且 C ≤ max(26, 0.2·vWhite)）
 *       会把过曝浅格与缝连成一条几百 px 的假段，整条吞掉 4 条缝。
 *     · 缝心 = 彩度双沿 50% 电平的中点，起点取采样窗**远端**（格体外侧）向内找交叉。
 *     · 按 dC 加权拟合；残差门改成**加权 RMS**（拟合是加权的、门却取绝对最大，
 *       一条噪声缝就能否决整条证据）。
 *     · 决策优先级里 `gaps` 提到 `caps-both` 之前：闭式解 R−L=14ws+15gap 隐含
 *       「13 个格间缝 + 2 个端缝等宽」，本卡不成立（蓝端端缝实测 25 px、格间 19 px）。
 *     · 框内竖条纹改**亮度/彩度双通道取 max**；兜底扫描窗 ±0.4 → **±1.4 ws**
 *       （目标沿 s 的周期恰好 = 1 pitch，窗窄于 1 pitch 时 argmin 会静默撞边界）。
 *
 *   R12（块门去尺度化）
 *     · 原来三道块门全是相对**画幅**的绝对量（BLOCK_MIN_AREA = 0.002×画幅等），
 *       卡在画面里一小就直接 blocks-lt-6。现在全部换成与尺度无关的门：
 *       形状（边长 ≥ 5 px、长宽比 ≤ 1.4、**实心度 fill = area/(w·h) ≥ 0.6**）、
 *       每色只取面积最大的前 10 个候选、成对判据相对候选**自身边长**
 *       （|Δcx| < 1.0·max(sa,sb)、|Δcy| > 1.5·max(sa,sb)）。
 *     · typicalSide 的簇可信度按**簇内像素总面积**排，不按成员个数 —— 计数不是尺度。
 *
 *   v4（输出截图范围扩大）
 *     · 旧裁剪区只覆盖「尺 + 上下两条三色带」，6 个大色块完全在框外。
 *       CROP_T_HALF_B 1.2 → 3.2，新增 CROP_S_PAD_B = 0.6（s 两端各外扩）。
 *     · 新增 cropToImage(frame, crop)：按 crop.corners 做四点仿射，裁出正视图像。
 *       **坑**：corners 顺序是 NW/NE/SE/SW，映射时要自己排成对边。
 *
 * 坐标系与编号（契约，不可变）
 * ----------------------------------------------------------------------------
 *   · 像素系：左上原点，x 向右，y 向下。
 *   · 格点系 (s, t)：P(s) = (mx,my) + s·u + t(s)·n，t(s) = a·s + b。
 *       u  单位向量，指向「蓝端 → 红端」，s 沿此方向递增；
 *       n  单位向量，n = (-uy, ux)；
 *       sStart 定义为第 1 格（蓝端）左缘的 s 值。
 *   · 编号：内部 code 1..14 从蓝端数；对外只暴露 n = 15 − code，从红端数。
 *       即 cells[0].n === 1 恒为红端那一格，且 cells 按 n 升序。
 *   · lattice / latticeFinal 永远在「传入帧」坐标系，不做缩放。
 *     几何输出（blocks / cells / bands / crop.corners）按 coordSpace 决定：
 *       detectFrame  → 'frame'（传入帧尺寸）
 *       detectMarker → 'source'（原图尺寸，已乘 scale）
 *     之所以不缩放 lattice：s 是沿 u 的标量，当 scaleX ≠ scaleY 时 u 不再是
 *     单位向量，缩放后的格点系无法保持自洽。要换算请用结果的 scale 字段。
 *
 * 用法
 * ----------------------------------------------------------------------------
 *   const { detectMarker, createDetector, cropToImage } = require('./marker-detect.v4')
 *
 *   const r = detectMarker({ data: rgba, width: w, height: h })
 *   if (r.status !== 'rejected') {
 *     for (const c of r.cells) use(c.n, c.x, c.y, c.votes)   // n: 1 = 红端
 *   }
 *
 *   const det = createDetector({ maxDimension: 640, relLight: true })
 *   const r2 = det.detectMarker(frame)                       // 独立的 Scratch
 *
 *   const shot = cropToImage(frame, r.crop)                  // 正视输出截图（含 6 大色块）
 *
 * @module marker-detect/v4
 */

/* ============================================================================
 * 1. 物理规格 / 默认参数 / 状态枚举 / 阈值
 * ==========================================================================*/

/**
 * 卡片的物理规格。换卡片变体时只改这里。
 * @property {number} cellCount  小色块个数
 * @property {number} kWs        小色块边长 / 大色块边长（实测 0.62~0.66，取中位）
 * @property {number} anchorCode 第 anchorCode 号小格左缘与蓝大块左缘平齐（仅模型层用）
 */
const MARKER_SPEC = Object.freeze({
  cellCount: 14,
  kWs: 0.64,
  anchorCode: 4
})

/**
 * 全部可选参数的默认值。resolveOptions() 把调用方传的值合并到这份基线上。
 * @property {number}  maxDimension 降采样上限（<=0 表示不降采样）
 * @property {boolean} refine       是否跑相位精修
 * @property {boolean} polish       是否跑第三阶段条纹抛光（默认关，见文件头 B）
 * @property {number}  polishRange  polish 的搜索半宽 / ws
 * @property {boolean} relLight     缝的相对亮度补偿（阴影场景，默认关）
 * @property {boolean} draw         把结果画进像素并返回 drawn
 * @property {boolean} debug        是否分配诊断块
 * @property {boolean} useCap       精修是否使用黑帽内缘证据
 * @property {boolean} useGap       精修是否使用缝位证据
 * @property {boolean} noRotB       仅离线对照：关掉 B 的消旋转修正
 * @property {object}  spec         物理规格覆盖
 */
const DEFAULTS = Object.freeze({
  maxDimension: 320,
  refine: true,
  polish: false,
  polishRange: 0.2,
  relLight: false,
  draw: false,
  debug: false,
  useCap: true,
  useGap: true,
  noRotB: false,
  spec: MARKER_SPEC
})

/** 三态判决。ok = 门禁全过且成活率达标；degraded = 几何成立但不达标；rejected = 几何不成立。 */
const STATUS = Object.freeze({
  OK: 'ok',
  DEGRADED: 'degraded',
  REJECTED: 'rejected'
})

/** rejected 的具体原因，稳定枚举。 */
const REJECT_REASON = Object.freeze({
  BAD_INPUT: 'bad-input',
  BLOCKS_LT_6: 'blocks-lt-6',
  LATTICE_FAILED: 'lattice-failed'
})

/** 最终格阵的相位来源，稳定枚举。 */
const PHASE_SOURCE = Object.freeze({
  MODEL: 'model',
  CAPS_BOTH: 'caps-both',
  CAP_RED: 'cap-red',
  CAP_BLUE: 'cap-blue',
  GAPS: 'gaps',
  GAPS_ARBITRATED: 'gaps-arbitrated',
  STRIPES: 'stripes'
})

/**
 * 相位来源的可信度分级。模型层的 sStart 由 MARKER_SPEC.anchorCode 这一个硬编码
 * 物理假设推出，而黑尺是独立粘贴件、与大色块并不绑死 —— 所以 model 分支永远
 * 只能算低置信，只能当四路证据全灭时的兜底。
 */
const CONFIDENCE = Object.freeze({
  HIGH: 'high', // caps-both / cap-red / cap-blue / gaps
  MEDIUM: 'medium', // gaps-arbitrated / stripes
  LOW: 'low' // model
})

/**
 * 全部硬阈值。名字与 v1 保持一致，便于逐条对照。
 * 凡是比值型的都相对「图内白基准 vWhite」或「B / ws / pitch」，与分辨率无关。
 */
const THRESHOLDS = Object.freeze({
  /* 自适应灰度阈值（× vWhite） */
  DARK_RATIO: 0.55,
  LIGHT_RATIO: 0.78,
  /* 缝的相对亮度补偿（阴影场景，仅 relLight 时启用） */
  REL_LIGHT_D: 12,
  REL_LIGHT_R: 1.12,
  /* 白基准估计 */
  WHITE_SAMPLE_MAX: 60000,
  WHITE_PCT: 0.9,
  WHITE_MIN: 120,
  WHITE_FALLBACK: 200,
  /* 颜色掩膜 */
  MASK_SUM_MIN: 60,
  MASK_RED_RATIO: 1.4,
  MASK_GB_RATIO: 1.2,
  /* 大色块候选
   * v4（R12）：原来的 BLOCK_MIN_AREA（0.002 × 画幅）是**绝对**门，等于把
   * 「这块是不是大色块」绑在「卡在画面里占多大」上 —— 卡一小就全灭：
   * 142049 的六个块只有 57~59 px（3086~3360 px² < 3709），150053 更小（31 px / ~870 px²）。
   * 现在拆成三层，全部与尺度无关：
   *   ① 形状：近方形（aspect）+ 实心（fill）—— 噪声斑点与粘连区都过不了实心门；
   *   ② 计数上限：每种颜色只取**面积最大的前 BLOCK_TOP_N 个**候选去估计尺度（计数不是尺度）；
   *   ③ 成对判据：同列 / 上下分开的容差都改成**相对候选自身边长**，不再相对画幅。
   * 面积门剩下的唯一职责是「别把 1~2 px 的噪点当候选」，由 BLOCK_MIN_SIDE_PX 承担。 */
  BLOCK_MIN_SIDE_PX: 5,
  BLOCK_FILL_MIN: 0.6,
  BLOCK_TOP_N: 10,
  BLOCK_COL_TOL_SIDE: 1.0,
  BLOCK_ROW_SEP_SIDE: 1.5,
  BLOCK_ASPECT: 1.4,
  BLOCK_CLUSTER_TOL: 1.2,
  BLOCK_MAX_SIDE: 2.5,
  /* （v4 删掉了 BLOCK_MIN_AREA / BLOCK_COL_TOL / BLOCK_ROW_SEP —— 三者都是相对画幅的绝对量，
   *   正是「卡变小就全灭」的根源，已由上面那组相对量取代。）*/
  /* 逐格 4 票 */
  CELL_UP_OFF_WS: 0.14,
  CELL_SIDE_GAP_FRAC: 0.5,
  CELL_PROBE_R_WS: 0.18,
  CELL_BODY_R_WS: 0.2,
  CELL_MIN_VOTES: 3,
  /* 黑帽内缘 */
  CAP_SAMPLE_HALF_WS: 0.45,
  CAP_BLACK_RATIO: 0.45,
  CAP_MIN_CONTRAST: 40,
  CAP_EDGE_FRAC: 0.42,
  /* v2.1：CAP_MAX_DEV_WS 不再当 veto。它是「相对模型预期」的偏移，而模型本身
   * 可能就是错的 —— 用它否决证据等于自证循环。现在只用来标注 suspect。 */
  CAP_MAX_DEV_WS: 1.5,
  CAP_SUSPECT_DEV_WS: 0.65,
  CAP_MIN_RUN_WS: 0.2,
  CAP_CAP_IN_WS: 0.06,
  CAP_CAP_OUT_WS: 0.35,
  PROFILE_STEP_PX: 0.5,
  /* 缝位 */
  GAP_BRIGHT_RATIO: 0.86,
  GAP_CHROMA_RATIO: 0.2,
  GAP_CHROMA_MIN: 26,
  GAP_MIN_CONTRAST: 30,
  GAP_FIT_MAX_RESID: 0.08,
  /* v2.1：残差超限不再直接丢弃，降级为「弱证据」；超过下面这条才真丢。 */
  GAP_WEAK_MAX_RESID_P: 0.2,
  GAP_WEAK_MIN_COUNT: 5,
  /* v2.2 稳健拟合：MAD 迭代剔除离群缝的下限容差（× pitch），
   * 以及「缝心序列跨多少个 pitch 才算强证据」的门槛。 */
  GAP_KEEP_RESID_P: 0.15,
  GAP_STRONG_SPAN: 8,
  /* v3（R11）：缝在亮度上几乎不可见（13 条格间缝的亮度对比 dL 只有 1.2~16.1），
   * 但在彩度上是巨量信号（最强的 11|12 缝 dC=123）。所以缝心改用「彩度双沿中点」，
   * 并按 dC 加权 —— 旧版把 dC=2.9 的缝和 dC=123 的缝等权，是残差 2.15px 的主因。
   * 座位本身也从「亮度段」改成「彩度谷」（GAP_VALLEY_*）。 */
  GAP_EDGE_MIN_DC: 4.0,           /* 谷深（相对两侧格体）低于此值不算缝 */
  GAP_VALLEY_BODY_LO_WS: 0.45,    /* 「格体」采样窗（相对谷心，单位 ws） */
  GAP_VALLEY_BODY_HI_WS: 1.1,     /* 小格只有 1 ws 宽 —— 窗不能越过它落进下一条缝 */
  GAP_VALLEY_LOCAL_WS: 0.35,      /* 谷底必须在 ±这个范围内是最小值 */
  GAP_VALLEY_MIN_SEP_P: 0.5,      /* 两个候选谷相距小于这个就只留最深的 */
  GAP_W_MIN: 1.0,                 /* 权重下限（保证每条缝还有一点发言权） */
  GAP_W_STRONG: 12.0,             /* 单条缝算「强」的门槛 */
  GAP_STRONG_MIN_W2: 2,           /* 至少这么多条强缝，gaps 才算强证据 */
  GAP_OK_SPAN: 4,                 /* 跨度够这个数就允许「gaps 优先于 caps-both」 */
  GAP_MIN_COUNT: 3,
  GAP_WIDTH_MIN_P: 0.1,
  GAP_WIDTH_MAX_P: 0.6,
  GAP_SEARCH_SPAN_P: 0.1,
  GAP_PITCH_STEPS: 3000,
  /* 竖条纹 */
  STRIPE_NU: 41,
  STRIPE_NT: 9,
  STRIPE_T_HALF_WS: 0.3,
  STRIPE_MID_U: 0.3,
  STRIPE_EDGE_U: 0.38,
  STRIPE_AMP_RATIO: 0.16,
  STRIPE_MEAN_RATIO: 0.06,
  /* 三色带（G2） */
  BAND_OFF_B: 0.55,
  BAND_HALF_B: 0.45,
  BAND_SAMPLES: 5,
  BAND_CHROMA_MIN: 0.25,
  BAND_COLORED_MIN: 0.35,
  /* 三色带切段 */
  SPLIT_OFF_B: 0.55,
  SPLIT_R_WS: 0.15,
  SPLIT_SAMPLES: 72,
  SPLIT_MIN_LEN_P: 0.6,
  /* 蓝端黑区（G3） */
  END_OFF_WS: 0.45,
  END_R_WS: 0.2,
  /* 相位决策 */
  CONFLICT_WS: 0.3,
  ARBITRATE_RATIO: 0.8,
  MAX_SHIFT_WS: 1.2,
  /* v3（R11）：旧上限 0.4 是错的 —— 目标函数周期恰为 1 pitch，窗口只要 < 1 个 pitch，
   * argmin 就可能落在窗外。133609 上模型误差正好 0.52 pitch，窄窗把它整个漏掉。
   * 现在扫 ±1.4 ws（≈ ±1 pitch），再用抛物线插值 + 一轮精扫；整数歧义由
   * 缝位 / 黑帽给出的 seed 消掉（取离 seed 更近的那个极小）。 */
  FALLBACK_RANGE_WS: 1.4,
  FALLBACK_STEPS: 29,
  FALLBACK_FINE_RANGE_WS: 0.16,
  FALLBACK_FINE_STEPS: 9,
  FALLBACK_MAX_WS: 1.4,
  FALLBACK_EXPAND: 1.0,
  /* v2.1：绝对门 best<=0.06·vWhite 在「整尺偏半个量级」时必然全灭，
   * 改为「相对模型相位有实质改善即采纳」。 */
  FALLBACK_ADOPT_RATIO: 0.7,
  FALLBACK_TIE_RATIO: 1.15,   /* 两个极小深度接近时，取离 seed 更近的那个 */
  POLISH_STEPS: 9,
  POLISH_ADOPT_IMPROVE: 1.0,
  POLISH_ADOPT_WS: 0.15,
  /* 裁剪区（＝输出截图）
   * v4：原来的 1.2 只够装「尺 + 上下两条三色带」，6 个大色块在 t ∈ ±2.9·B 上，落在框外。
   * 实测 12 张图的最大需求是 ±2.9B（理论值 = 块心到尺心 2.4B + 半块 0.5B），取 3.2B 留余量。
   * 纵向两端各加 CROP_S_PAD_B·B：实测块在尺两端之外最少还剩 0.47B，加 0.6B 让它有富余。 */
  CROP_T_HALF_B: 3.2,
  CROP_S_PAD_B: 0.6,
  CROP_MIN_PX: 8,
  /* 达标线：门禁全过之外，还要求成活格数不低于此 */
  OK_COUNT_MIN: 10
})

/* ============================================================================
 * 2. 通用工具
 * ==========================================================================*/

/** @typedef {[number, number]} Point */

/**
 * 与 Python `_round(v) = int(math.floor(v + 0.5))` 逐位同口径的取整。
 *
 * v5：不能直接用 Math.round。两者只在「v + 0.5 这一步」上有分歧 —— 坐标值在
 * 1000~2000 px 时 double 的 ulp 已到 2e-13，`v + 0.5` 会把
 * 2000.4999999999998 舍入成 2001.0，于是 Python 进到 2001 而 Math.round 停在
 * 2000。落在像素边界上就是**采到相邻像素**，两份实现对不出来。
 */
function rint(v) {
  return Math.floor(v + 0.5)
}

/** 升序数组的分位（就地取值，不复制）。 */
function pctl(sorted, q) {
  if (!sorted.length) return 0
  const i = Math.min(
    sorted.length - 1,
    Math.max(0, rint(q * (sorted.length - 1)))
  )
  return sorted[i]
}

/** 主色分类：红 / 绿 / 蓝 / 灰 / 暗。 */
function classifyRGB(c) {
  if (!c) return 'none'
  const r = c[0]
  const g = c[1]
  const b = c[2]
  const mx = Math.max(r, g, b)
  const mn = Math.min(r, g, b)
  if (mx < THRESHOLDS.MASK_SUM_MIN) return 'dark'
  if ((mx - mn) / mx < THRESHOLDS.BAND_CHROMA_MIN) return 'gray'
  if (r === mx) return 'red'
  if (g === mx) return 'green'
  return 'blue'
}

/** 合并配置：基线 + 覆盖。返回新对象（基线已冻结，不会被改）。 */
function resolveOptions(overrides) {
  const o = overrides || {}
  const out = {}
  for (const k in DEFAULTS) out[k] = DEFAULTS[k]
  for (const k in o) if (o[k] !== undefined) out[k] = o[k]
  out.spec = o.spec || DEFAULTS.spec
  return out
}

/** 覆盖已解析的配置。 */
function mergeOptions(base, overrides) {
  if (!overrides) return base
  const out = {}
  for (const k in base) out[k] = base[k]
  for (const k in overrides) if (overrides[k] !== undefined) out[k] = overrides[k]
  out.spec = overrides.spec || base.spec
  return out
}

/* ============================================================================
 * 3. 输入契约
 * ==========================================================================*/

/**
 * @typedef {Object} Frame
 * @property {Uint8Array|Uint8ClampedArray} data RGBA8888 交错、行优先、左上原点
 * @property {number} width  正整数
 * @property {number} height 正整数
 * @property {number} stride 每行字节数，默认 width*4；允许 > width*4（ROI / 对齐）
 */

/**
 * 归一化并校验外部输入。这是唯一允许把 ArrayBuffer 转成视图的地方。
 * @param {Frame} input
 * @returns {Frame|null} 不合法返回 null（调用方翻译成 status='rejected'）
 */
function normalizeFrame(input) {
  if (!input || typeof input !== 'object') return null
  const raw = input.data
  if (!raw) return null
  let view = null
  if (raw instanceof ArrayBuffer) view = new Uint8ClampedArray(raw)
  else if (ArrayBuffer.isView(raw) && raw.BYTES_PER_ELEMENT === 1) view = raw
  if (!view) return null

  const width = input.width | 0
  const height = input.height | 0
  if (!(width > 0) || !(height > 0)) return null

  const stride = input.stride ? input.stride | 0 : width * 4
  if (stride < width * 4) return null
  if (view.length < stride * height) return null

  return { data: view, width, height, stride }
}

/** 最近邻降采样。目标尺寸已小于上限时原样返回（不复制）。 */
function downsample(frame, maxDimension, scratch) {
  const srcW = frame.width
  const srcH = frame.height
  const limit = maxDimension
  if (!(limit > 0) || Math.max(srcW, srcH) <= limit) return frame
  const scale = limit / Math.max(srcW, srcH)
  const dstW = rint(srcW * scale)
  const dstH = rint(srcH * scale)
  const bytes = dstW * dstH * 4
  if (scratch && (!scratch.downsample || scratch.downsample.length !== bytes)) {
    scratch.downsample = new Uint8ClampedArray(bytes)
  }
  const dst = scratch ? scratch.downsample : new Uint8ClampedArray(bytes)
  const src = frame.data
  const sStride = frame.stride
  for (let y = 0; y < dstH; y++) {
    const srcRow = Math.floor(y / scale) * sStride
    const dstRow = y * dstW * 4
    for (let x = 0; x < dstW; x++) {
      const si = srcRow + Math.floor(x / scale) * 4
      const di = dstRow + x * 4
      dst[di] = src[si]
      dst[di + 1] = src[si + 1]
      dst[di + 2] = src[si + 2]
      dst[di + 3] = src[si + 3]
    }
  }
  return { data: dst, width: dstW, height: dstH, stride: dstW * 4 }
}

/* ============================================================================
 * 4. 层 0 —— 像素层
 * ==========================================================================*/

/**
 * @typedef {Object} Channels
 * @property {Frame} frame
 * @property {number} width
 * @property {number} height
 * @property {Uint8Array} red   红掩膜（0/1）
 * @property {Uint8Array} green 绿掩膜（0/1）
 * @property {Uint8Array} blue  蓝掩膜（0/1）
 * @property {Uint8Array} gray    灰度（BT.601 整数权重），长度 width*height（紧凑，不含 stride）
 * @property {Uint8Array} chroma  彩度 max(RGB) − min(RGB)（v3/R11 新增：缝在彩度上是巨量信号，
 *                                 亮度上几乎不可见 —— 13 条格间缝的亮度对比只有 1.2~16.1）
 */

/** 每个检测器实例持有的可增长缓冲池。不再有模块级单例。 */
function createScratch() {
  return {
    downsample: null,
    red: null,
    green: null,
    blue: null,
    gray: null,
    chroma: null,
    visited: null,
    queue: null
  }
}

function ensureScratch(scratch, n) {
  if (!scratch.visited || scratch.visited.length < n) {
    scratch.visited = new Uint8Array(n)
    scratch.queue = new Int32Array(n)
  }
}

function ensureChannels(scratch, n) {
  if (!scratch.red || scratch.red.length < n) {
    scratch.red = new Uint8Array(n)
    scratch.green = new Uint8Array(n)
    scratch.blue = new Uint8Array(n)
    scratch.gray = new Uint8Array(n)
    scratch.chroma = new Uint8Array(n)
  }
}

/**
 * 逐像素算灰度与三张颜色掩膜。
 * 判色用 RGB 比值，不用绝对色相，避免受白平衡影响。
 */
function computeChannels(frame, scratch) {
  const W = frame.width
  const H = frame.height
  const n = W * H
  ensureChannels(scratch, n)
  const red = scratch.red
  const green = scratch.green
  const blue = scratch.blue
  const gray = scratch.gray
  const chroma = scratch.chroma
  red.fill(0, 0, n)
  green.fill(0, 0, n)
  blue.fill(0, 0, n)

  const d = frame.data
  const stride = frame.stride
  const sumMin = THRESHOLDS.MASK_SUM_MIN
  const rRatio = THRESHOLDS.MASK_RED_RATIO
  const gbRatio = THRESHOLDS.MASK_GB_RATIO

  let i = 0
  for (let y = 0; y < H; y++) {
    let p = y * stride
    for (let x = 0; x < W; x++, i++, p += 4) {
      const r = d[p]
      const g = d[p + 1]
      const b = d[p + 2]
      gray[i] = (r * 299 + g * 587 + b * 114) / 1000
      const mx = r > g ? (r > b ? r : b) : g > b ? g : b
      const mn = r < g ? (r < b ? r : b) : g < b ? g : b
      chroma[i] = mx - mn
      if (r + g + b > sumMin) {
        if (r > g * rRatio && r > b * rRatio) red[i] = 1
        else if (g > r * gbRatio && g > b * gbRatio) green[i] = 1
        else if (b > r * gbRatio && b > g * gbRatio) blue[i] = 1
      }
    }
  }
  return { frame, width: W, height: H, red, green, blue, gray, chroma }
}

/**
 * 图内「白基准」：灰度的 90 百分位，下限 WHITE_MIN。
 * 所有暗/亮阈值都以它为基准，从而实现自适应。
 */
function estimateWhite(img) {
  const gray = img.gray
  const n = img.width * img.height
  const hist = new Int32Array(256)
  const step = Math.max(1, Math.floor(n / THRESHOLDS.WHITE_SAMPLE_MAX))
  let total = 0
  for (let i = 0; i < n; i += step) {
    hist[gray[i]]++
    total++
  }
  const target = total * (1 - THRESHOLDS.WHITE_PCT)
  let acc = 0
  for (let v = 255; v >= 0; v--) {
    acc += hist[v]
    if (acc >= target) return Math.max(THRESHOLDS.WHITE_MIN, v)
  }
  return THRESHOLDS.WHITE_FALLBACK
}

/** 单像素 RGB（越界返回 null）。 */
function rgbaAt(img, x, y) {
  const xx = rint(x)
  const yy = rint(y)
  if (xx < 0 || xx >= img.width || yy < 0 || yy >= img.height) return null
  const p = yy * img.frame.stride + xx * 4
  const d = img.frame.data
  return [d[p], d[p + 1], d[p + 2]]
}

/** 小窗口平均灰度（越界像素不计入；全越界返回 255）。 */
function meanV(img, x, y, r) {
  const cx = rint(x)
  const cy = rint(y)
  const W = img.width
  const H = img.height
  const g = img.gray
  let s = 0
  let n = 0
  for (let dy = -r; dy <= r; dy++) {
    const yy = cy + dy
    if (yy < 0 || yy >= H) continue
    const row = yy * W
    for (let dx = -r; dx <= r; dx++) {
      const xx = cx + dx
      if (xx < 0 || xx >= W) continue
      s += g[row + xx]
      n++
    }
  }
  return n ? s / n : 255
}

/** 小窗口平均 RGB（越界像素不计入；全越界返回 [0,0,0]）。 */
function meanRGB(img, x, y, r) {
  const cx = rint(x)
  const cy = rint(y)
  const W = img.width
  const H = img.height
  const stride = img.frame.stride
  const d = img.frame.data
  let R = 0
  let G = 0
  let B = 0
  let n = 0
  for (let dy = -r; dy <= r; dy++) {
    const yy = cy + dy
    if (yy < 0 || yy >= H) continue
    const row = yy * stride
    for (let dx = -r; dx <= r; dx++) {
      const xx = cx + dx
      if (xx < 0 || xx >= W) continue
      const p = row + xx * 4
      R += d[p]
      G += d[p + 1]
      B += d[p + 2]
      n++
    }
  }
  return n ? [rint(R / n), rint(G / n), rint(B / n)] : [0, 0, 0]
}

/* ============================================================================
 * 5. 层 1 —— 几何层（只读通道数组，不读像素）
 * ==========================================================================*/

/**
 * @typedef {Object} Block
 * @property {'red'|'green'|'blue'} color
 * @property {number} x 包围盒左上
 * @property {number} y
 * @property {number} w
 * @property {number} h
 * @property {number} cx 包围盒中心
 * @property {number} cy
 * @property {number} area 连通域像素数
 */

/**
 * @typedef {Object} Lattice
 * @property {number} ux @property {number} uy 行方向单位向量（蓝端 → 红端）
 * @property {number} nx @property {number} ny 法向单位向量（= -uy, ux）
 * @property {number} mx @property {number} my 原点（三列中点均值）
 * @property {number} a  @property {number} b  行基线 t(s) = a·s + b
 * @property {number} B     大色块边长（已消旋转修正）
 * @property {number} ws    小色块边长 = kWs·B
 * @property {number} pitch 步距
 * @property {number} sStart 第 1 格（蓝端）左缘的 s
 * @property {number} pitchModel   模型层给出的步距
 * @property {number} sStartModel  模型层给出的原点
 * @property {number} residual 三列中点对行基线的最大偏离（px，仅诊断）
 * @property {number} sBlue @property {number} sRed 蓝/红列在 u 上的投影（诊断）
 * @property {string[]} cols  三列的颜色名，按 s 升序
 * @property {string} phaseSource 见 PHASE_SOURCE
 * @property {number} phaseShiftWs  (sStart − sStartModel) / ws
 * @property {number} pitchDeltaPct (pitch / pitchModel − 1) · 100
 */

/** 格位坐标：P(s) = base + s·u + t(s)·n。 */
function pointAt(lat, s) {
  const t = lat.a * s + lat.b
  return [
    lat.mx + s * lat.ux + t * lat.nx,
    lat.my + s * lat.uy + t * lat.ny
  ]
}

/** 第 code 格中心的 s（code 从蓝端数，1..cellCount）。 */
function cellCenterS(lat, code) {
  return lat.sStart + (code - 1) * lat.pitch + lat.ws / 2
}

/** 第 code 格的左右缘 s（左 < 右）。 */
function cellSpan(lat, code) {
  const s0 = lat.sStart + (code - 1) * lat.pitch
  return { s0, s1: s0 + lat.ws }
}

/** 三点拟合直线方向（最小二乘），返回单位向量，约定指向 +x。 */
function fitLineDir(pts) {
  let sx = 0
  let sy = 0
  let sxx = 0
  let sxy = 0
  const n = pts.length
  for (const p of pts) {
    sx += p[0]
    sy += p[1]
    sxx += p[0] * p[0]
    sxy += p[0] * p[1]
  }
  const den = n * sxx - sx * sx
  if (Math.abs(den) < 1e-9) return [1, 0]
  const k = (n * sxy - sx * sy) / den
  const len = Math.hypot(1, k)
  let ux = 1 / len
  let uy = k / len
  if (ux < 0) {
    ux = -ux
    uy = -uy
  }
  return [ux, uy]
}

/** 连通域（BFS，4 邻域）。scratch 提供 visited 与 queue。 */
function findComponents(mask, W, H, scratch) {
  const n = W * H
  ensureScratch(scratch, n)
  const visited = scratch.visited
  const queue = scratch.queue
  visited.fill(0, 0, n)
  const comps = []
  for (let start = 0; start < n; start++) {
    if (!mask[start] || visited[start]) continue
    let head = 0
    let tail = 0
    queue[tail++] = start
    visited[start] = 1
    let minX = W
    let maxX = 0
    let minY = H
    let maxY = 0
    let area = 0
    while (head < tail) {
      const idx = queue[head++]
      area++
      const x = idx % W
      const y = (idx / W) | 0
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      if (x > 0 && mask[idx - 1] && !visited[idx - 1]) {
        visited[idx - 1] = 1
        queue[tail++] = idx - 1
      }
      if (x < W - 1 && mask[idx + 1] && !visited[idx + 1]) {
        visited[idx + 1] = 1
        queue[tail++] = idx + 1
      }
      if (y > 0 && mask[idx - W] && !visited[idx - W]) {
        visited[idx - W] = 1
        queue[tail++] = idx - W
      }
      if (y < H - 1 && mask[idx + W] && !visited[idx + W]) {
        visited[idx + W] = 1
        queue[tail++] = idx + W
      }
    }
    comps.push({
      x: minX,
      y: minY,
      w: maxX - minX + 1,
      h: maxY - minY + 1,
      cx: (minX + maxX) / 2,
      cy: (minY + maxY) / 2,
      area
    })
  }
  return comps
}

/**
 * 典型侧长：在「彼此相差 20% 以内」的所有簇里挑最可信的一簇，返回其中位数。
 *
 * v4（R12）改口径：**按簇的像素总面积**挑，不再按成员个数挑。
 * 个数在两种情形下会骗人：
 *   · 133609 的绿色有 5 个 6×6 的同尺寸噪点 —— 个数与真块簇打平（6:6），
 *     旧实现「平手取先出现的」把票投给了噪点，med 变成 6 ⇒ cap=15 ⇒ 真块全被剔掉。
 *   · 真块是**实打实的大面积**，6 个 92×92 的像素总量比一堆 6×6 高两个数量级。
 * 面积是尺度无关的（不像「相对画幅的占比」），正好补上这一层。
 *
 * @param {number[]} sides
 * @param {number[]=} areas 与 sides 一一对应的像素面积；不给时退化为 side²
 */
function typicalSide(sides, areas) {
  const pairs = sides.map((v, i) => [v, areas ? areas[i] : v * v])
  pairs.sort((a, b) => a[0] - b[0])
  const s = pairs.map((p) => p[0])
  const ar = pairs.map((p) => p[1])
  let bi = -1
  let bj = -1
  let bscore = -1
  for (let i = 0; i < s.length; i++) {
    let j = i
    while (j + 1 < s.length && s[j + 1] <= s[i] * THRESHOLDS.BLOCK_CLUSTER_TOL) j++
    let score = 0
    for (let k = i; k <= j; k++) score += ar[k]
    if (score > bscore) {
      bscore = score
      bi = i
      bj = j
    }
  }
  if (bscore <= 0 || bi < 0) return 0
  return s[(bi + bj) >> 1]
}

/**
 * 找 6 个大色块：每色取「同尺寸、同列、上下分开」的一对方块。
 * 顺序必须是「先按形状筛掉背景，再在剩下的里配尺寸最一致的一对」——
 * 反过来（先按面积最大配对）会让大面积同色背景（桌布、墙面）抢走一个名额。
 *
 * v4（R12）：三层门全部与尺度无关 —— 形状（近方形 + 实心）→ 每色面积前 N → 成对
 * 判据用**相对候选边长的**列容差 / 行距。原来的绝对面积门会让「卡在画面里变小」
 * 直接退化成 0 个块（142049 / 150053 都是这么死的）。
 */
function findBigBlocks(img, opts) {
  const W = img.width
  const H = img.height
  const masks = [
    ['red', img.red],
    ['green', img.green],
    ['blue', img.blue]
  ]
  const aspect = THRESHOLDS.BLOCK_ASPECT
  const minSide = THRESHOLDS.BLOCK_MIN_SIDE_PX
  const fillMin = THRESHOLDS.BLOCK_FILL_MIN
  const topN = THRESHOLDS.BLOCK_TOP_N
  const cand = {}
  const sides = []
  const areas = []
  for (const [name, mask] of masks) {
    const comps = findComponents(mask, W, H, opts.scratch)
    const quads = []
    for (const c of comps) {
      if (c.w < minSide || c.h < minSide) continue
      if (c.w / c.h >= aspect || c.h / c.w >= aspect) continue
      if (c.area < fillMin * c.w * c.h) continue   /* 空心 / 长条 / 粘连成的不规则区 */
      quads.push(c)
    }
    /* 真块恒为该色面积最大的候选之一；截断到前 N 个，是为了让下面的 typicalSide
     * 不被成百上千个同色小噪点拖走（142204 的红就有 3000+ 个连通域）。 */
    quads.sort((a, b) => b.area - a.area)
    if (quads.length > topN) quads.length = topN
    cand[name] = quads
    for (const c of quads) {
      sides.push(Math.max(c.w, c.h))
      areas.push(c.area)
    }
  }
  if (!sides.length) return []
  const med = typicalSide(sides, areas)
  if (med <= 0) return []
  const cap = med * THRESHOLDS.BLOCK_MAX_SIDE
  const colTol = THRESHOLDS.BLOCK_COL_TOL_SIDE
  const rowSep = THRESHOLDS.BLOCK_ROW_SEP_SIDE

  const blocks = []
  for (const [name] of masks) {
    const qs = []
    for (const c of cand[name]) if (Math.max(c.w, c.h) <= cap) qs.push(c)
    let best = null
    for (let i = 0; i < qs.length; i++) {
      for (let j = i + 1; j < qs.length; j++) {
        const a = qs[i]
        const b = qs[j]
        const sa = Math.max(a.w, a.h)
        const sb = Math.max(b.w, b.h)
        const ref = Math.max(sa, sb)
        if (Math.abs(a.cx - b.cx) >= colTol * ref) continue
        if (Math.abs(a.cy - b.cy) <= rowSep * ref) continue
        const dev =
          (Math.abs(sa - sb) + Math.abs(sa - med) + Math.abs(sb - med)) / (med || 1)
        if (!best || dev < best.dev) best = { a, b, dev }
      }
    }
    if (best) {
      blocks.push({ color: name, ...best.a }, { color: name, ...best.b })
    }
  }
  return blocks
}

/**
 * 用 6 个大色块的几何建立格点坐标系。
 *
 * 尺寸的取向修正：块的 w/h 是**轴对齐包围盒**，正方形转过 θ 后两条边都被
 * (|cosθ| + |sinθ|) 放大。用行方向单位向量 u 直接把这个放大除掉：k = |ux| + |uy|。
 * 不修的话 ws 会同步虚高，格间白缝被吃掉——这正是「第 1 格与黑端之间的缝
 * 没有或者过小」在旋转样张上的成因。
 *
 * @returns {Lattice|null} 拟合失败返回 null
 */
function buildLattice(blocks, opts) {
  const spec = opts.spec
  if (!blocks || blocks.length < 6) return null

  const byColor = {}
  for (const b of blocks) {
    ;(byColor[b.color] = byColor[b.color] || []).push(b)
  }
  if (!byColor.blue || !byColor.green || !byColor.red) return null
  const cols = Object.keys(byColor).sort(
    (a, b) => byColor[a][0].cx - byColor[b][0].cx
  )
  if (cols.length !== 3) return null

  const pair = {}
  for (const c of cols) {
    const arr = byColor[c].slice().sort((a, b) => a.cy - b.cy)
    if (arr.length < 2) return null
    pair[c] = [arr[0], arr[arr.length - 1]]
  }

  /* 行方向：上下两排各自拟合，取平均 */
  const uTop = fitLineDir(cols.map((c) => [pair[c][0].cx, pair[c][0].cy]))
  const uBot = fitLineDir(cols.map((c) => [pair[c][1].cx, pair[c][1].cy]))
  let ux = (uTop[0] + uBot[0]) / 2
  let uy = (uTop[1] + uBot[1]) / 2
  const ul = Math.hypot(ux, uy)
  if (!isFinite(ul) || ul < 1e-6) return null
  ux /= ul
  uy /= ul
  if (ux < 0) {
    ux = -ux
    uy = -uy
  }
  /* 大色块边长：6 个块的中位数，除以旋转放大系数 */
  const kRot = opts.noRotB ? 1 : Math.abs(ux) + Math.abs(uy)
  const sizes = []
  for (const c of cols) {
    for (const p of pair[c]) sizes.push((p.w + p.h) / 2 / kRot)
  }
  sizes.sort((a, b) => a - b)
  const B = sizes[sizes.length >> 1]
  if (!(B > 0)) return null

  /* 三列中点（行基线控制点） */
  const mids = cols.map((c) => [
    (pair[c][0].cx + pair[c][1].cx) / 2,
    (pair[c][0].cy + pair[c][1].cy) / 2
  ])
  let mx = 0
  let my = 0
  for (const m of mids) {
    mx += m[0]
    my += m[1]
  }
  mx /= 3
  my /= 3

  /* 整卡倒转 180° 时画面左右色序会反转，格点轴仍须指向蓝端 → 红端。 */
  const markerMid = (color) => [
    (pair[color][0].cx + pair[color][1].cx) / 2,
    (pair[color][0].cy + pair[color][1].cy) / 2
  ]
  const blueMid = markerMid('blue')
  const redMid = markerMid('red')
  const redFromBlue =
    (redMid[0] - blueMid[0]) * ux + (redMid[1] - blueMid[1]) * uy
  const orientationFlipped = redFromBlue < 0
  if (orientationFlipped) {
    ux = -ux
    uy = -uy
  }
  const nx = -uy
  const ny = ux

  /* 中点连线在 (u,n) 下线性拟合 t = a·s + b */
  const pts = mids.map((m) => {
    const dx = m[0] - mx
    const dy = m[1] - my
    return [dx * ux + dy * uy, dx * nx + dy * ny]
  })
  let sa = 0
  let st = 0
  let ss = 0
  let stt = 0
  for (const p of pts) {
    sa += p[0]
    st += p[1]
    ss += p[0] * p[0]
    stt += p[0] * p[1]
  }
  const n = pts.length
  const den = n * ss - sa * sa
  const a = Math.abs(den) > 1e-6 ? (n * stt - sa * st) / den : 0
  const b = (st - a * sa) / n
  let residual = 0
  for (const p of pts) residual = Math.max(residual, Math.abs(p[1] - (a * p[0] + b)))

  /* 各列在 u 方向的投影 */
  const sCol = {}
  for (const c of cols) {
    const dx = (pair[c][0].cx + pair[c][1].cx) / 2 - mx
    const dy = (pair[c][0].cy + pair[c][1].cy) / 2 - my
    sCol[c] = dx * ux + dy * uy
  }
  const sBlue = sCol.blue
  const sRed = sCol.red

  /* 尺寸与间距：全部由 B 推出 */
  const ws = spec.kWs * B
  const span = spec.cellCount - spec.anchorCode
  const pitch = (sRed - sBlue + B - ws) / span
  if (!(pitch > ws * 0.85) || !(pitch < ws * 2.0)) return null

  const sStart = sBlue - B / 2 - (spec.anchorCode - 1) * pitch

  return {
    ux,
    uy,
    nx,
    ny,
    mx,
    my,
    a,
    b,
    B,
    ws,
    pitch,
    sStart,
    pitchModel: pitch,
    sStartModel: sStart,
    residual,
    sBlue,
    sRed,
    cols,
    orientationFlipped,
    phaseSource: PHASE_SOURCE.MODEL,
    phaseShiftWs: 0,
    pitchDeltaPct: 0
  }
}

/** 复制一份 lattice 并替换相位字段（不改原对象）。 */
function withPhase(lat, patch) {
  const out = {}
  for (const k in lat) out[k] = lat[k]
  for (const k in patch) out[k] = patch[k]
  return out
}

/* ============================================================================
 * 6. 层 2 —— 量测层（读像素，只产出「测量结果」，不做任何决定）
 * ==========================================================================*/

/**
 * @typedef {Object} CapProbe
 * @property {boolean} usable 这一端的黑帽是否可用
 * @property {string|null} reason 不可用原因（稳定码）
 * @property {number|null} edgePx 黑帽内缘的 s（格点系）
 * @property {number|null} devPx  内缘相对模型预期位置的偏移（px）
 * @property {number|null} devWs  同上，单位 ws
 * @property {number|null} capRatio 帽区平均亮度 / vWhite
 * @property {number|null} capLum
 * @property {number} contrast 剖面局部对比（P95 − P05）
 * @property {number} darkLum
 * @property {number} brightLum
 * @property {Object|null} rejected 被拒的那一次跃迁（诊断）
 */

/**
 * 复刻 numpy 的 np.linspace(start, stop, num)：`i*step + start`，且末点强制 = stop。
 *
 * v5：JS 原写法 `start + i/(num-1)` 与 numpy 的 `i*((stop-start)/(num-1)) + start`
 * 在浮点上差 1 ULP（例：3/40=0.075 但 3*0.025=0.07500000000000001），
 * 落在取整边界上会翻转采样像素 —— 两份实现必须逐位同口径。
 */
function linspace(start, stop, num) {
  const out = new Array(num)
  const step = (stop - start) / (num - 1)
  for (let i = 0; i < num; i++) out[i] = i * step + start
  out[num - 1] = stop
  return out
}

/** 沿 s 采样一条带：返回该处沿 t 的平均亮度 L 与平均彩度 C。 */
function stripSample(img, lat, s, halfT) {
  /* v5：与 Python `_t_offsets` 同口径：d = -halfT + k*step，不累加（累加有误差） */
  const step = Math.max(1, halfT / 8)
  let L = 0
  let C = 0
  let n = 0
  for (let k = 0; ; k++) {
    const d = -halfT + k * step
    if (d > halfT + 1e-9) break
    const t = lat.a * s + lat.b + d
    const x = rint(lat.mx + s * lat.ux + t * lat.nx)
    const y = rint(lat.my + s * lat.uy + t * lat.ny)
    const c = rgbaAt(img, x, y)
    if (!c) continue
    L += (c[0] * 299 + c[1] * 587 + c[2] * 114) / 1000
    const mx = Math.max(c[0], c[1], c[2])
    const mn = Math.min(c[0], c[1], c[2])
    C += mx - mn
    n++
  }
  return n ? { L: L / n, C: C / n } : null
}

/** 沿 s 从 sA 采到 sB，得到一条 1D 剖面（prof[0] 在 sA 侧）。 */
function stripProfile(img, lat, halfT, sA, sB, step) {
  const n = Math.max(4, rint(Math.abs(sB - sA) / step))
  const sArr = linspace(sA, sB, n + 1)
  const prof = new Array(n + 1)
  for (let i = 0; i <= n; i++) {
    const q = stripSample(img, lat, sArr[i], halfT)
    prof[i] = { s: sArr[i], L: q ? q.L : null, C: q ? q.C : null }
  }
  return prof
}

function makeCapProbe(reason, contrast, darkLum, brightLum, rejected) {
  return {
    usable: false,
    reason,
    edgePx: null,
    devPx: null,
    devWs: null,
    capRatio: null,
    capLum: null,
    contrast,
    darkLum,
    brightLum,
    suspect: false,
    rejected: rejected || null
  }
}

/**
 * 从内侧往外扫，找第一处「亮段（缝）→ 暗段（黑帽）」跃迁。
 * 四条门：亮段够长、暗段够长、暗段确实是黑、内缘落在模型预期 ±CAP_MAX_DEV_WS·ws 内。
 */
function scanCapEdge(prof, vWhite, ws, sExpect) {
  const stepPx = Math.abs(prof[1].s - prof[0].s) || 1
  const vals = []
  for (let i = 0; i < prof.length; i++) if (prof[i].L !== null) vals.push(prof[i].L)
  if (vals.length < 8) return makeCapProbe('too-few-samples', 0, 0, 0, null)
  vals.sort((a, b) => a - b)
  const darkLum = pctl(vals, 0.05)
  const brightLum = pctl(vals, 0.95)
  const contrast = brightLum - darkLum
  if (contrast < THRESHOLDS.CAP_MIN_CONTRAST) {
    return makeCapProbe('low-contrast', contrast, darkLum, brightLum, null)
  }
  const tThr = darkLum + THRESHOLDS.CAP_EDGE_FRAC * contrast
  const minRun = Math.max(
    3,
    rint((THRESHOLDS.CAP_MIN_RUN_WS * ws) / stepPx)
  )
  let brightRun = 0
  let firstReject = null

  for (let i = 0; i < prof.length - 1; i++) {
    const v = prof[i].L
    if (v === null) continue
    if (v >= tThr) {
      brightRun++
      continue
    }
    let j = i
    while (j < prof.length && prof[j].L !== null && prof[j].L < tThr) j++
    const darkLen = j - i
    if (darkLen >= minRun && brightRun >= minRun) {
      /* 亚像素过阈点落在 i−1 与 i 之间 */
      let e = prof[i].s
      const pa = prof[i - 1].L
      const pb = prof[i].L
      if (pa !== null && pb !== null && pa !== pb) {
        e = prof[i - 1].s + ((tThr - pa) / (pb - pa)) * (prof[i].s - prof[i - 1].s)
      }
      /* 帽区平均亮度：内缘再往外 0.06~0.35·ws */
      const d1 = Math.max(1, rint((THRESHOLDS.CAP_CAP_IN_WS * ws) / stepPx))
      const d2 = Math.max(
        d1 + 1,
        rint((THRESHOLDS.CAP_CAP_OUT_WS * ws) / stepPx)
      )
      let sum = 0
      let cnt = 0
      for (let k = i + d1; k <= i + d2 && k < prof.length; k++) {
        if (prof[k].L === null) continue
        sum += prof[k].L
        cnt++
      }
      const capLum = cnt ? sum / cnt : 255
      const capRatio = capLum / vWhite
      const devPx = e - sExpect
      if (
        capRatio < THRESHOLDS.CAP_BLACK_RATIO &&
        Math.abs(devPx) <= THRESHOLDS.CAP_MAX_DEV_WS * ws
      ) {
        return {
          usable: true,
          reason: null,
          edgePx: e,
          devPx,
          devWs: devPx / ws,
          capRatio,
          capLum,
          contrast,
          darkLum,
          brightLum,
          suspect: Math.abs(devPx) > THRESHOLDS.CAP_SUSPECT_DEV_WS * ws,
          rejected: null
        }
      }
      if (!firstReject) {
        firstReject = {
          edgePx: e,
          capRatio,
          devPx,
          reason: capRatio >= THRESHOLDS.CAP_BLACK_RATIO ? 'cap-not-black' : 'edge-out-of-window'
        }
      }
    }
    brightRun = 0
    i = j - 1
  }
  const reason = firstReject ? firstReject.reason : 'no-bright-dark-transition'
  return makeCapProbe(reason, contrast, darkLum, brightLum, firstReject)
}

/**
 * 量两端黑帽内缘。蓝端期望 sStart − gap；红端期望 sStart + cellCount·pitch。
 * @returns {{blue: CapProbe, red: CapProbe, halfT: number}}
 */
function measureAnchors(img, lat, vWhite, opts) {
  const spec = opts.spec
  const ws = lat.ws
  const halfT = THRESHOLDS.CAP_SAMPLE_HALF_WS * ws
  const p = lat.pitch
  const step = THRESHOLDS.PROFILE_STEP_PX
  const gap = Math.max(2, p - ws)

  const profL = stripProfile(
    img, lat, halfT,
    lat.sStart + 0.30 * ws, lat.sStart - 1.6 * p, step
  )
  const blue = scanCapEdge(profL, vWhite, ws, lat.sStart - gap)

  /* v2.1：红端给两个起点，优先用原窗口（多数图已验证），扫不到跃迁才内移。
   * 原窗口整段由模型算死，模型一偏就把起点推进真实黑帽内部，连「亮→暗」跃迁
   * 都采不到（133609 就是这样）；但无条件内移会改变「第一个跃迁」的身份，
   * 在旋转样张上误检（IMG_4302）。所以做成「先窄后宽」的退化链。
   *
   * v5：这段 JS 原本漏了（只有第一个起点），导致 133609 / 141529 上
   * caps.red.usable 与 Python 不一致（py=true, js=false）。 */
  const sRExpect = lat.sStart + spec.cellCount * p
  let red = null
  for (const s0 of [
    lat.sStart + (spec.cellCount - 1) * p + 0.70 * ws,
    lat.sStart + (spec.cellCount - 1) * p - 0.30 * ws
  ]) {
    const profR = stripProfile(img, lat, halfT, s0, sRExpect + 1.6 * p, step)
    red = scanCapEdge(profR, vWhite, ws, sRExpect)
    if (red.usable) break
  }

  return { blue, red: red || makeCapProbe('no-profile', 0, 0, 0, null), halfT }
}

/**
 * @typedef {Object} GapMeasurement
 * @property {boolean} ok
 * @property {boolean} weak          v2.1：残差超限 / 无强缝时降级，但证据仍可用
 * @property {string|null} reason
 * @property {number} count          参与拟合的缝数
 * @property {number} countRaw       原始候选数
 * @property {number[]} seamsPx      缝心位置（格点系）
 * @property {number[]} widthsPx     缝宽
 * @property {number[]} weights      每条缝的权重（= 彩度谷深 dC，下限 GAP_W_MIN）
 * @property {number[]} contrastDc   每条缝的彩度对比
 * @property {number|null} pitch
 * @property {number|null} sStart    反推出的第 1 格左缘
 * @property {number[]|null} sStartCandidates  ±1 pitch 三个候选（消 m0 取整模糊）
 * @property {number|null} residMaxPx  未加权最大残差（诊断用）
 * @property {number|null} residRmsPx  **加权 RMS 残差（判据用）**
 * @property {number|null} spanPitches 参与拟合的缝跨越的节距数
 */

function gapsFail(reason, count, centers, widths, pitch, resid) {
  return {
    ok: false,
    weak: false,
    reason,
    count,
    countRaw: count,
    droppedSpan: 0,
    droppedOutlier: 0,
    seamsPx: centers,
    widthsPx: widths || [],
    weights: null,
    contrastDc: null,
    weightMax: null,
    strongCount: null,
    pitch: pitch === undefined ? null : pitch,
    sStart: null,
    sStartCandidates: null,
    residMaxPx: resid === undefined ? null : resid,
    residRmsPx: resid === undefined ? null : resid,
    spanPitches: null
  }
}

/** 中位数（跳过 null）；空则 null。 */
function medOf(arr, from, to) {
  const v = []
  for (let i = from; i < to; i++) if (arr[i] !== null && arr[i] !== undefined && !isNaN(arr[i])) v.push(arr[i])
  if (!v.length) return null
  v.sort((a, b) => a - b)
  const m = v.length >> 1
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2
}

/**
 * 量缝位并做周期拟合。
 *
 * v3（R11）：**缝是「彩度」事件，不是「亮度」事件。**
 * 旧版座位靠「L 高 + C 低」的连通段，这条门在两个方向都不牢：
 *   · 13 条格间缝的亮度对比只有 1.2~16.1（中位 5.8），亮度上根本盖不住；
 *   · 过曝的浅色小格本身也「高亮 + 低彩度」，133609 上直接连成一条宽 254 px
 *     （＝3.3 个 pitch）的假段，把 m=5..8 四条缝整个吞掉。
 * 现在座位改成找**彩度剖面的局部极小**（谷底＝缝，谷两侧＝格体），缝心用
 * **彩度双沿中点**，拟合按 dC 加权，残差门用**加权 RMS**。
 *
 * 刻意不做「按模型就近指派 k」的硬取整 —— 模型相位本身可能就是错的，
 * 硬取整会把错误锁死。
 *
 * @param {number} sPrior 用于消掉缝序号整数模糊（mod pitch）的近似原点
 */
function measureGaps(img, lat, vWhite, sPrior, opts) {
  const ws = lat.ws
  const halfT = THRESHOLDS.CAP_SAMPLE_HALF_WS * ws
  const p = lat.pitch
  const step = THRESHOLDS.PROFILE_STEP_PX
  const sA = lat.sStart - 1.8 * p
  const sB = lat.sStart + (opts.spec.cellCount + 1.4) * p
  const prof = stripProfile(img, lat, halfT, sA, sB, step)

  const lDark = vWhite * THRESHOLDS.CAP_BLACK_RATIO

  const nProf = prof.length
  const sArr = new Array(nProf)
  const LArr = new Array(nProf)
  const CArr = new Array(nProf)
  for (let i = 0; i < nProf; i++) {
    sArr[i] = prof[i].s
    LArr[i] = prof[i].L
    CArr[i] = prof[i].C
  }

  /** 在采样下标 [lo, hi] 上找 C 穿过 level 的亚采样位置。 */
  function cross(lo, hi, level, rising) {
    if (hi <= lo) return null
    for (let k = lo + 1; k <= hi; k++) {
      const a = CArr[k - 1]
      const b = CArr[k]
      if (a === null || b === null || a === undefined || b === undefined) continue
      if (rising && a < level && level <= b) {
        return sArr[k - 1] + ((level - a) / (b - a)) * (sArr[k] - sArr[k - 1])
      }
      if (!rising && a >= level && level > b) {
        return sArr[k - 1] + ((a - level) / (a - b)) * (sArr[k] - sArr[k - 1])
      }
    }
    return null
  }

  /* ---- 座位：彩度剖面的局部极小 ---- */
  const bodyLo = THRESHOLDS.GAP_VALLEY_BODY_LO_WS * ws
  const bodyHi = THRESHOLDS.GAP_VALLEY_BODY_HI_WS * ws
  const locWs = THRESHOLDS.GAP_VALLEY_LOCAL_WS * ws
  const minDc = THRESHOLDS.GAP_EDGE_MIN_DC
  const dLo = Math.max(1, rint(bodyLo / step))
  const dHi = Math.max(dLo + 1, rint(bodyHi / step))
  const dLoc = Math.max(1, rint(locWs / step))

  const valleys = []
  for (let i = 0; i < nProf; i++) {
    const ci = CArr[i]
    const li = LArr[i]
    if (ci === null || li === null) continue
    if (li < lDark) continue          /* 太暗：黑槽 / 黑帽 / 尺外暗背景，不是缝 */
    const a0 = Math.max(0, i - dHi)
    const a1 = i - dLo
    const b0 = i + dLo
    const b1 = Math.min(nProf, i + dHi + 1)
    if (a1 <= a0 || b1 <= b0) continue
    /* 必须在 ±dLoc 内是最小值 */
    const w0 = Math.max(0, i - dLoc)
    const w1 = Math.min(nProf, i + dLoc + 1)
    let isMin = true
    for (let k = w0; k < w1; k++) {
      const ck = CArr[k]
      if (ck === null) continue
      if (ck < ci) { isMin = false; break }
    }
    if (!isMin) continue
    const LB = medOf(CArr, a0, a1)
    const RB = medOf(CArr, b0, b1)
    if (LB === null || RB === null) continue
    const depth = Math.min(LB, RB) - ci
    if (depth < minDc) continue
    valleys.push({ i, depth, a0, a1, b0, b1 })
  }

  /* 同一谷附近只留最深的那个（局部极小可能连续几个采样点都成立） */
  const minSep = THRESHOLDS.GAP_VALLEY_MIN_SEP_P * p
  valleys.sort((x, y) => y.depth - x.depth)
  const picked = []
  for (const v of valleys) {
    const sv = sArr[v.i]
    let ok = true
    for (const q of picked) if (Math.abs(sv - sArr[q.i]) < minSep) { ok = false; break }
    if (ok) picked.push(v)
  }
  picked.sort((x, y) => x.i - y.i)

  const centers = []
  const widths = []
  const weights = []
  const contras = []
  for (const v of picked) {
    const CG = CArr[v.i]
    const CL = medOf(CArr, v.a0, v.a1)
    const CR = medOf(CArr, v.b0, v.b1)
    let ctr = null
    let wdt = 0
    let depth = v.depth
    if (CL !== null && CR !== null) {
      /* 彩度双沿中点：左右各自用各自的 50% 电平，避免亮度不对称带来的偏置。
       * 起点取窗的**远端**（格体外侧），向谷底找交叉 —— 从近端起找会在
       * 「近端本身已被缝的彩度晕染压低」时找不到交叉而整条退化。 */
      const xl = cross(v.a0, v.i, (CL + CG) / 2, false)
      const xr = cross(v.i, v.b1 - 1, (CR + CG) / 2, true)
      if (xl !== null && xr !== null && xr > xl) {
        ctr = 0.5 * (xl + xr)
        wdt = xr - xl
      }
    }
    if (ctr === null) {
      ctr = sArr[v.i]            /* 退化：就用谷底位置，权重压到最小 */
      depth = THRESHOLDS.GAP_W_MIN
    }
    centers.push(ctr)
    widths.push(wdt)
    weights.push(Math.max(depth, THRESHOLDS.GAP_W_MIN))
    contras.push(depth)
  }

  const n = centers.length
  if (n < THRESHOLDS.GAP_MIN_COUNT) {
    return gapsFail('too-few-gaps', n, centers, widths)
  }

  /* 亮暗对比门：缝与格之间得真有对比，否则“缝”可能是大片白底 */
  const lums = []
  for (let i = 0; i < prof.length; i++) if (prof[i].L !== null) lums.push(prof[i].L)
  lums.sort((a, b) => a - b)
  if (pctl(lums, 0.95) - pctl(lums, 0.2) < THRESHOLDS.GAP_MIN_CONTRAST) {
    return gapsFail('low-contrast', n, centers, widths)
  }

  /* ---- 稳健周期拟合：相位圆均值 + 最小残差（v3：按 dC 加权） ---- */
  const sRef = centers[0]
  const lo = 1 - THRESHOLDS.GAP_SEARCH_SPAN_P
  const hi = 1 + THRESHOLDS.GAP_SEARCH_SPAN_P
  const stepP = p / THRESHOLDS.GAP_PITCH_STEPS
  let best = null
  for (let pc = p * lo; pc <= p * hi; pc += stepP) {
    let sx = 0
    let sy = 0
    for (let i = 0; i < n; i++) {
      const th = 2 * Math.PI * (((centers[i] - sRef) / pc) % 1 + 1)
      sx += weights[i] * Math.cos(th)
      sy += weights[i] * Math.sin(th)
    }
    if (sx === 0 && sy === 0) continue
    let off = (Math.atan2(sy, sx) / (2 * Math.PI)) * pc
    off = (((off % pc) + 1.5 * pc) % pc) - pc / 2
    let mxr = 0
    for (let i = 0; i < n; i++) {
      const k = rint((centers[i] - sRef - off) / pc)
      const r = centers[i] - sRef - off - k * pc
      if (Math.abs(r) > mxr) mxr = Math.abs(r)
    }
    if (!best || mxr < best.mx) best = { pitch: pc, off, mx: mxr }
  }
  if (!best) return gapsFail('fit-failed', n, centers, widths)

  /* ---- 稳健加权最小二乘（v3） ----
   * 旧版把「缝心 → 整数序号 k」一次性分配完就直接拟合，任何落在尺子之外的伪缝
   * 都会把 pitch 拉偏（133609 上 s≈532 的亮区在卡片右端之外，k=16 越界，
   * 单枪匹马把 pitch 从 77.38 拽到 76.97、把残差从 2.2 撑到 4.4）。
   * 所以先剔「k 越界」，再按 MAD 迭代剔离群。
   * v3 再加一层：权重 = 该缝的彩度对比 dC。dC=2.9 的缝（两侧都是近白格）和 dC=123
   * 的缝（两侧都是饱和黄）本来不该等权 —— 等权正是残差 2.15px 的主因。 */
  function fit(sel, ph0, off0) {
    let ph = ph0 === undefined ? best.pitch : ph0
    let off = off0 === undefined ? best.off : off0
    let pf = ph
    let y0 = off
    let kk = []
    for (let it = 0; it < 6; it++) {
      kk = []
      let sw = 0
      let sy = 0
      let swk = 0
      let swkk = 0
      let swky = 0
      for (const i of sel) {
        const k = rint((centers[i] - sRef - off) / ph)
        const wi = weights[i]
        const y = centers[i] - sRef
        kk.push(k)
        sw += wi
        sy += wi * y
        swk += wi * k
        swkk += wi * k * k
        swky += wi * k * y
      }
      const den = sw * swkk - swk * swk
      if (Math.abs(den) < 1e-9) return null
      pf = (sw * swky - swk * sy) / den
      y0 = (sy - pf * swk) / sw
      if (Math.abs(pf - ph) < 1e-9 && Math.abs(y0 - off) < 1e-9) break
      ph = pf
      off = y0
    }
    return { pitch: pf, y0, kk }
  }

  const specCells = opts.spec.cellCount
  let sel = []
  for (let i = 0; i < n; i++) sel.push(i)
  let fitRes = fit(sel)
  if (!fitRes) return gapsFail('degenerate', n, centers, widths)

  /* 缝的**绝对序号 m 必须落在 m∈[0, cellCount]**（m=0 与 m=cellCount 是两端端缝）。
   * k 只是相对 centers[0] 的序号，得借 sPrior 换算成 m 才有物理含义。 */
  const ghEst = (fitRes.pitch - ws) / 2
  const m0First = rint((centers[0] - sPrior + ghEst) / fitRes.pitch)
  sel = sel.filter((i, idx) => {
    const m = fitRes.kk[idx] + m0First
    return m >= 0 && m <= specCells
  })
  if (sel.length < THRESHOLDS.GAP_MIN_COUNT) {
    return gapsFail('out-of-span', n, centers, widths)
  }
  const droppedSpan = n - sel.length
  fitRes = fit(sel, fitRes.pitch, fitRes.y0)
  if (!fitRes) return gapsFail('degenerate', n, centers, widths)

  /* MAD 迭代剔离群 */
  let droppedOut = 0
  const minKeep = Math.max(THRESHOLDS.GAP_MIN_COUNT, Math.ceil(0.7 * sel.length))
  for (let it = 0; it < 3; it++) {
    const pf0 = fitRes.pitch
    const y00 = fitRes.y0
    const rr = sel.map((i, idx) =>
      Math.abs(centers[i] - sRef - (y00 + pf0 * fitRes.kk[idx]))
    )
    const rs = rr.slice().sort((a, b) => a - b)
    const med = rs[rs.length >> 1]
    const adev = rs.map((r) => Math.abs(r - med)).sort((a, b) => a - b)
    const mad = (adev.length ? adev[adev.length >> 1] : 0) * 1.4826
    const tol = Math.max(3.5 * mad, THRESHOLDS.GAP_KEEP_RESID_P * pf0)
    const keep = []
    for (let idx = 0; idx < sel.length; idx++) if (rr[idx] <= tol) keep.push(sel[idx])
    if (keep.length === sel.length || keep.length < minKeep) break
    droppedOut += sel.length - keep.length
    sel = keep
    fitRes = fit(sel, pf0, y00)
    if (!fitRes) return gapsFail('degenerate', n, centers, widths)
  }

  const pitchFit = fitRes.pitch
  const yAtK0 = fitRes.y0
  const ks = fitRes.kk
  const nUsed = sel.length
  const sAtK0 = sRef + yAtK0

  /* v3：残差门改成**加权 RMS**。拟合是加权的（浅谷的缝心定位本来就是噪声主导，
   * 权重被压到 1），但残差门原来是「取所有缝的绝对最大」—— 于是一条 dC=5 的
   * 噪声缝可以把整条证据否掉，而它对 pitch 的实际影响不到千分之一。 */
  let residMax = 0
  let swAll = 0
  let swR2 = 0
  for (let idx = 0; idx < sel.length; idx++) {
    const r = Math.abs(centers[sel[idx]] - sRef - (yAtK0 + pitchFit * ks[idx]))
    if (r > residMax) residMax = r
    const wi = weights[sel[idx]]
    swAll += wi
    swR2 += wi * r * r
  }
  const residRms = swAll > 0 ? Math.sqrt(swR2 / swAll) : residMax
  if (!(pitchFit > p * lo) || !(pitchFit < p * hi)) {
    return gapsFail('pitch-out-of-range', n, centers, widths, pitchFit, residRms)
  }

  /* v2.1：残差超限只降级为「弱证据」，不再直接丢弃。 */
  let weak = false
  if (residRms > THRESHOLDS.GAP_FIT_MAX_RESID * pitchFit) {
    if (
      residRms > THRESHOLDS.GAP_WEAK_MAX_RESID_P * pitchFit ||
      nUsed < THRESHOLDS.GAP_WEAK_MIN_COUNT
    ) {
      return gapsFail('residual-too-large', n, centers, widths, pitchFit, residRms)
    }
    weak = true
  }

  /* v3：一条高对比缝都没有时，整个拟合其实没有硬约束，降级为弱证据。 */
  let wMax = 0
  let wStrong = 0
  for (const w of weights) {
    if (w > wMax) wMax = w
    if (w >= THRESHOLDS.GAP_W_STRONG) wStrong++
  }
  if (wStrong < THRESHOLDS.GAP_STRONG_MIN_W2) weak = true

  /* 缝中心 s_gap(m) = sStart − gap/2 + m·pitch，m = 0..cellCount */
  const gapHalf = (pitchFit - ws) / 2
  const m0 = rint((sAtK0 + gapHalf - sPrior) / pitchFit)
  const sStartFit = sAtK0 + gapHalf - m0 * pitchFit

  return {
    ok: !weak,
    weak,
    reason:
      residRms > THRESHOLDS.GAP_FIT_MAX_RESID * pitchFit
        ? 'residual-too-large'
        : weak
          ? 'low-contrast-seams'
          : null,
    count: nUsed,
    countRaw: n,
    droppedSpan,
    droppedOutlier: droppedOut,
    seamsPx: centers,
    widthsPx: widths,
    weights,
    contrastDc: contras,
    weightMax: wMax,
    strongCount: wStrong,
    pitch: pitchFit,
    sStart: sStartFit,
    /* m0 依赖 sPrior 取整，sPrior 本身可能偏近半个 pitch。给出 ±1 三个候选，
     * 由条纹目标消掉这个整数模糊（条纹的强项正是「框内是否跨格」）。 */
    sStartCandidates: [sStartFit - pitchFit, sStartFit, sStartFit + pitchFit],
    residMaxPx: residMax,
    residRmsPx: residRms,
    spanPitches: ks[ks.length - 1] - ks[0]
  }
}

/**
 * 量一个已划分好的框内部的竖条纹。
 *
 * 这是「块内颜色一致性」的正确目的：不是看格子颜色均不均匀，而是看**这个框里
 * 有没有一条明显的竖条纹**——有就说明框跨过了小色块边界，这一格划分错了。
 *
 * 做法：u ∈ [−0.5, +0.5] 取 NU 点，每点对 t ∈ ±0.3·ws 平均，得 1D 剖面；
 * 基准取全剖面中位数（对条纹本身稳健，顺带让格自带的暗边不干扰）。
 *
 * v3（R11）：亮度和彩度是**互补**的两条通道，各自算一遍 `_amp()` 后取较大者 ——
 *   两个同色格之间的白缝：亮度只有 ~20 灰阶（n=12/11 的 dL 仅 14.6），彩度是 140→5→140；
 *   紧挨黑槽 / 黑帽的框：反差全在亮度，彩度几乎为零（n=1 实测 ampL 208 / ampC 3.3）。
 *
 * @returns {{med:number, innerAmpPx:number, innerAtU:number, innerWidthU:number,
 *            innerChannel:string, innerAmpLumPx:number, innerAmpChromaPx:number,
 *            edgeAmpPx:number, midFlatPx:number, profile:number[],
 *            profileChroma:number[]}|null}
 */
function cellStripe(img, lat, code, opts) {
  const NU = THRESHOLDS.STRIPE_NU
  const NT = THRESHOLDS.STRIPE_NT
  const ws = lat.ws
  const sC = cellCenterS(lat, code)
  /* v5：亮度必须从原始 RGB **现算浮点** lum，不能用 img.gray。
   * img.gray 是 Uint8Array，(299R+587G+114B)/1000 写进去会被截断成整数，
   * 平均 9 点后仍有 ~0.17 灰阶的系统性偏低，足以让 ampLumPx 与 Python 差 5%。
   * Python 侧走 _lattice_lum_chroma（浮点），这里必须同口径。
   * 注意：stripeMean 会进 status 判据（见下方 stripeOk），所以这里改的不只是诊断值。 */
  const src = img.frame.data
  const stride = img.frame.stride || img.width * 4
  /* u / t 网格必须与 Python 的 np.linspace 逐位一致（见 linspace 注释） */
  const uArr = linspace(-0.5, 0.5, NU)
  const tBase = linspace(-1.0, 1.0, NT)
  const m = new Array(NU)
  const mc = new Array(NU)
  const au = new Array(NU)
  for (let i = 0; i < NU; i++) {
    const u = uArr[i]
    au[i] = Math.abs(u)
    const s = sC + u * ws
    let sum = 0
    let sumC = 0
    let n = 0
    for (let j = 0; j < NT; j++) {
      const t = tBase[j] * THRESHOLDS.STRIPE_T_HALF_WS * ws
      const tt = lat.a * s + lat.b + t
      const x = rint(lat.mx + s * lat.ux + tt * lat.nx)
      const y = rint(lat.my + s * lat.uy + tt * lat.ny)
      if (x < 0 || x >= img.width || y < 0 || y >= img.height) continue
      const idx = y * img.width + x
      const p = y * stride + x * 4
      sum += (src[p] * 299 + src[p + 1] * 587 + src[p + 2] * 114) / 1000
      sumC += img.chroma[idx]
      n++
    }
    m[i] = n ? sum / n : null
    mc[i] = n ? sumC / n : null
  }
  let nGood = 0
  for (let i = 0; i < NU; i++) if (m[i] !== null) nGood++
  if (nGood < 8) return null

  /** 对一条 1D 剖面算（内部幅值, 峰值位置, 边缘幅值, 中段起伏, 幅值宽度）。 */
  function amp(prof) {
    const good = []
    for (let i = 0; i < NU; i++) if (prof[i] !== null) good.push(i)
    if (good.length < 8) return { a: 0, at: 0, e: 0, flat: 0, w: 0 }
    const vv = good.map((i) => prof[i]).slice().sort((a, b) => a - b)
    const med = vv[vv.length >> 1]
    const dd = new Array(NU)
    for (let i = 0; i < NU; i++) dd[i] = prof[i] === null ? null : Math.abs(prof[i] - med)
    let a = 0
    let at = 0
    let e = 0
    let lo = Infinity
    let hi = -Infinity
    for (const i of good) {
      if (au[i] <= THRESHOLDS.STRIPE_MID_U) {
        if (dd[i] > a) {
          a = dd[i]
          at = -0.5 + i / (NU - 1)
        }
        if (prof[i] < lo) lo = prof[i]
        if (prof[i] > hi) hi = prof[i]
      }
      if (au[i] >= THRESHOLDS.STRIPE_EDGE_U && dd[i] > e) e = dd[i]
    }
    const flat = lo === Infinity ? 0 : hi - lo
    let w = 0
    if (a > 0) {
      let cur = 0
      let best = 0
      for (let i = 0; i < NU; i++) {
        if (prof[i] === null || au[i] > THRESHOLDS.STRIPE_MID_U) {
          cur = 0
          continue
        }
        if (dd[i] >= 0.5 * a) {
          cur++
          if (cur > best) best = cur
        } else cur = 0
      }
      w = best / (NU - 1)
    }
    return { a, at, e, flat, w }
  }

  const L = amp(m)
  const C = amp(mc)
  let innerAmp
  let innerAt
  let innerWidth
  let chan
  if (C.a > L.a) {
    innerAmp = C.a
    innerAt = C.at
    innerWidth = C.w
    chan = 'chroma'
  } else {
    innerAmp = L.a
    innerAt = L.at
    innerWidth = L.w
    chan = 'lum'
  }

  const vals = []
  for (let i = 0; i < NU; i++) if (m[i] !== null) vals.push(m[i])
  vals.sort((a, b) => a - b)

  return {
    med: vals[vals.length >> 1],
    innerAmpPx: innerAmp,
    innerAtU: innerAt,
    innerWidthU: innerWidth,
    innerChannel: chan,
    innerAmpLumPx: L.a,
    innerAmpChromaPx: C.a,
    innerAtULum: L.at,
    innerAtUChroma: C.at,
    edgeAmpPx: Math.max(L.e, C.e),
    midFlatPx: Math.max(L.flat, C.flat),
    profile: m,
    profileChroma: mc
  }
}

/** 全 cellCount 格的平均 innerAmp —— 「整条尺划分得对不对」的全局标量，越小越好。 */
function stripeObjective(img, lat, opts) {
  const cellCount = opts.spec.cellCount
  let sum = 0
  let n = 0
  for (let code = 1; code <= cellCount; code++) {
    const st = cellStripe(img, lat, code, opts)
    if (!st) continue
    sum += st.innerAmpPx
    n++
  }
  return n ? sum / n : Infinity
}

/**
 * 造一个「相位 → 条纹目标」的评分器，内部记忆化。
 * decidePhase 需要它做仲裁与兜底搜索，但 decidePhase 本身不接触像素——
 * 像素访问全部被关在这个闭包里。
 */
function createStripeScorer(img, opts) {
  const memo = new Map()
  const base = opts
  return function score(lat) {
    const key = lat.sStart + '|' + lat.pitch + '|' + lat.ws
    let v = memo.get(key)
    if (v === undefined) {
      v = stripeObjective(img, lat, base)
      memo.set(key, v)
    }
    return v
  }
}

/* ============================================================================
 * 7. 层 3 —— 决策层（纯函数：不读像素、不持有状态）
 * ==========================================================================*/

/**
 * @typedef {Object} Measurements
 * @property {{blue:CapProbe, red:CapProbe, halfT:number}} caps
 * @property {GapMeasurement} gaps
 */

/**
 * @typedef {Object} Decision
 * @property {string} by 见 PHASE_SOURCE
 * @property {number} pitch
 * @property {number} sStart
 * @property {boolean} conflict 黑帽与缝位是否打架
 * @property {number|null} conflictDeltaWs
 * @property {{caps:number,gaps:number}|null} stripeScores 仲裁用的两路条纹目标
 * @property {Object|null} fallback 兜底搜索过程
 * @property {Object|null} polish 抛光过程
 * @property {string[]} notes 稳定码序列，按发生顺序
 */

/**
 * 由黑帽两端（或一端）推出的候选原点。纯计算，供编排层与决策层共用。
 *
 * v2.1：单端解里的端缝宽度改用「实测缝宽中位数」（gapMeas），不再想当然地用
 * pitch − ws。实测蓝端端缝比格间缝宽约 8 px，用模型 gap 会把这个误差原样搬进
 * sStart。两端都有时用的是闭式解，不涉及 gap。
 */
function capAnchors(caps, model, gapMeas) {
  const ws = model.ws
  const pitch = model.pitch
  const gap = gapMeas !== null && gapMeas !== undefined && gapMeas > 0 ? gapMeas : pitch - ws
  const useBlue = !!(caps && caps.blue && caps.blue.usable)
  const useRed = !!(caps && caps.red && caps.red.usable)
  let pitchCap = null
  let sStartCap = null
  if (useBlue && useRed) {
    /* 闭式解：R − L = 14·ws + 15·gap  ⇒  pitch = (R − L + ws) / 15 */
    pitchCap = (caps.red.edgePx - caps.blue.edgePx + ws) / 15
    sStartCap = caps.blue.edgePx + pitchCap - ws
  } else if (useRed) {
    /* 只有红端：节距沿用模型值（缝位节距在缝跨度上分辨不出）。
     * 红帽内缘 = sStart + 13·pitch + ws + gap */
    sStartCap = caps.red.edgePx - 13 * pitch - ws - gap
  } else if (useBlue) {
    /* 蓝帽内缘 = sStart − gap */
    sStartCap = caps.blue.edgePx + gap
  }
  return {
    useBlue,
    useRed,
    pitchCap,
    sStartCap,
    gapUsed: gap,
    sPrior: sStartCap !== null ? sStartCap : model.sStart
  }
}

/** 在给定相位网格上做一次「条纹目标最小」的扫描 + 抛物线插值。 */
function sweepPhase(model, ws, steps, ctx) {
  const vals = []
  for (let i = 0; i < steps.length; i++) {
    vals.push(ctx.score(withPhase(model, { sStart: model.sStart + steps[i] * ws })))
  }
  let bi = 0
  for (let i = 1; i < vals.length; i++) if (vals[i] < vals[bi]) bi = i
  let dOpt = steps[bi]
  if (bi > 0 && bi < steps.length - 1) {
    const y0 = vals[bi - 1]
    const y1 = vals[bi]
    const y2 = vals[bi + 1]
    const den = y0 - 2 * y1 + y2
    if (Math.abs(den) > 1e-6) {
      const off = (0.5 * (y0 - y2)) / den
      if (Math.abs(off) <= 1) dOpt = steps[bi] + off * (steps[bi + 1] - steps[bi])
    }
  }
  let before = vals[0]
  for (let i = 0; i < steps.length; i++) if (Math.abs(steps[i]) < 1e-9) before = vals[i]
  return { dOpt, before, best: vals[bi], values: vals, steps }
}

/**
 * 条纹兜底搜索（v3）。
 *
 * 旧版的「唯一窗 ±0.658 ws」是错的。那个上限是从「谷间距 = 1 pitch」推出来的，
 * 但它管的是**相邻谷之间**，不是「窗就够用」—— 只要窗窄于 1 个 pitch，argmin 就
 * 可能落在窗外。133609 上模型误差 0.52 pitch，±0.65 ws 的窗把它整个漏掉，
 * argmin 撞在边界上还被当成已收敛（这是本项目的经典坑：退化测度静默撞边界）。
 *
 * 现在：先扫 ±1.4 ws（≈ ±1 pitch）；若窗内有两个深度接近的极小（相隔 1 pitch），
 * 取**离 seed（模型相位）更近**的那个 —— 条纹目标本身分不出整数格，整数只能靠
 * 缝位/黑帽给的 seed。再做抛物线插值 + 一轮 ±0.16 ws 精扫。
 */
function fallbackScan(model, ws, ctx) {
  const nstep = THRESHOLDS.FALLBACK_STEPS | 0
  const rng = THRESHOLDS.FALLBACK_RANGE_WS
  const steps = []
  for (let i = 0; i <= nstep; i++) steps.push(-rng + (2 * rng * i) / nstep)
  const srch = sweepPhase(model, ws, steps, ctx)
  srch.rangeWs = rng

  const vals = srch.values
  const mins = []
  for (let i = 1; i < vals.length - 1; i++) {
    if (vals[i] <= vals[i - 1] && vals[i] <= vals[i + 1]) mins.push(i)
  }
  srch.localMinima = mins.map((i) => [steps[i], vals[i]])
  let idx = null
  if (mins.length) {
    const order = mins.slice().sort((a, b) => vals[a] - vals[b])
    idx = order[0]
    for (let k = 1; k < order.length; k++) {
      const j = order[k]
      if (vals[j] <= vals[idx] * THRESHOLDS.FALLBACK_TIE_RATIO && Math.abs(steps[j]) < Math.abs(steps[idx])) {
        idx = j
      }
    }
    /* 抛物线精修（在粗网格上） */
    if (idx > 0 && idx < vals.length - 1) {
      const y0 = vals[idx - 1]
      const y1 = vals[idx]
      const y2 = vals[idx + 1]
      const den = y0 - 2 * y1 + y2
      if (Math.abs(den) > 1e-6) {
        const off = (0.5 * (y0 - y2)) / den
        if (Math.abs(off) <= 1) {
          srch.dOpt = steps[idx] + off * (steps[idx + 1] - steps[idx])
          srch.best = vals[idx]
          srch.picked = 'coarse-parabola'
        }
      }
    }
  }
  srch.coarseDOpt = srch.dOpt

  /* 精扫 */
  const fr = THRESHOLDS.FALLBACK_FINE_RANGE_WS
  const fstep = THRESHOLDS.FALLBACK_FINE_STEPS | 0
  const d0 = srch.dOpt
  const fine = []
  for (let i = 0; i <= fstep; i++) fine.push(d0 - fr + (2 * fr * i) / fstep)
  const srchF = sweepPhase(model, ws, fine, ctx)
  srch.fineDOpt = srchF.dOpt
  srch.fineBest = srchF.best
  if (srchF.best <= srch.best) {
    srch.dOpt = srchF.dOpt
    srch.best = srchF.best
    srch.picked = 'fine'
  }
  return srch
}

function makeModelDecision(model, notes) {
  return {
    by: PHASE_SOURCE.MODEL,
    pitch: model.pitch,
    sStart: model.sStart,
    conflict: false,
    conflictDeltaWs: null,
    stripeScores: null,
    fallback: null,
    polish: null,
    notes: notes || []
  }
}

/**
 * 相位决策 —— 本模块唯一的「大脑」，完全由 measurements 决定输出。
 *
 * 优先级（v3）：强缝位 → 可用缝位 → 两端黑帽闭式解 → 单端黑帽 → 弱缝位 → 竖条纹兜底。
 * 之所以排队而不是加权平均：四路证据强度差得远（几何硬约束 > 实测样本 > 旁证），
 * 平均会让弱证据污染强证据。只有前两路与缝位明显打架（> CONFLICT_WS·ws）时，
 * 才用竖条纹指标做一次仲裁。
 *
 * @param {Lattice} model 模型格阵（只用 pitch / sStart / ws / B）
 * @param {Measurements} measurements
 * @param {{score:Function, vWhite:number, polish:boolean, polishRange:number}} ctx
 *        score(lattice) → number，由量测层注入（记忆化）
 * @returns {Decision}
 */
function decidePhase(model, measurements, ctx) {
  const ws = model.ws
  const notes = []
  const gaps = measurements.gaps

  /* v2.1：先拿缝位实测出的缝宽中位数，单端黑帽解要用它当端缝宽度。 */
  let gapMeas = null
  if (gaps && gaps.widthsPx && gaps.widthsPx.length) {
    const w = gaps.widthsPx.filter((v) => v !== null && v !== undefined && !isNaN(v))
    if (w.length) {
      const sw = w.slice().sort((a, b) => a - b)
      const m = sw.length >> 1
      gapMeas = sw.length % 2 ? sw[m] : (sw[m - 1] + sw[m]) / 2
    }
  }
  const anc = capAnchors(measurements.caps, model, gapMeas)
  if (anc.useBlue || anc.useRed) {
    notes.push(gapMeas !== null ? 'cap-gap-measured' : 'cap-gap-model')
  }

  let pitch = model.pitch
  let sStart = anc.sPrior
  let by = PHASE_SOURCE.MODEL
  let conflict = false
  let conflictDeltaWs = null
  let stripeScores = null
  let fallback = null

  /* v2.2：缝心序列跨得够宽时，它比两端黑帽的闭式解更硬 —— 闭式解 R−L=14ws+15gap
   * 隐含「13 个格间缝与 2 个端缝等宽」，而端缝在物理上可以更宽（本图蓝端端缝
   * 实测约 25px，格间缝 18.7px）。这个假设会把端缝多出的宽度摊到 15 份里，
   * 使 pitch 虚高、sStart 整体偏移。缝心是直接量格间缝，没有这个假设。
   * v3（R11）：强度判据再加「高对比缝条数」—— 跨得宽但没有一条缝有彩度对比时，
   * 那条拟合其实没有硬约束（133609 上 4 条强缝 dC = 51/123/73/58，其余 ≤ 5）。 */
  const span = gaps && gaps.spanPitches ? gaps.spanPitches : 0
  const strongN = gaps && gaps.strongCount ? gaps.strongCount : 0
  const gapsStrong = !!(
    gaps &&
    gaps.ok &&
    span >= THRESHOLDS.GAP_STRONG_SPAN &&
    strongN >= THRESHOLDS.GAP_STRONG_MIN_W2
  )
  /* v3：跨度够（≥ GAP_OK_SPAN）的普通缝位解也排在 caps-both 前面。闭式解的等宽
   * 假设在这类卡片上系统性偏 5 px，而缝位是直接测量、无假设。 */
  const gapsUsable = !!(gaps && gaps.ok && span >= THRESHOLDS.GAP_OK_SPAN)

  if (gapsStrong) {
    /* 直接用缝心拟合的原点，**不再**在 ±1·pitch 三个候选里挑。
     * 理由：条纹目标沿 s 的周期恰好就是一个 pitch（probe5 实测谷间距 = 1 pitch），
     * 用它来消「1 个 pitch 的整数歧义」是循环论证，只会随机挑错一格。
     * m0 的取整已经用了 sPrior（来自黑帽或模型），够用。 */
    pitch = gaps.pitch
    sStart = gaps.sStart
    by = PHASE_SOURCE.GAPS
    notes.push('gaps-strong')
  } else if (gapsUsable) {
    pitch = gaps.pitch
    sStart = gaps.sStart
    by = PHASE_SOURCE.GAPS
    notes.push('gaps-over-caps')
  } else if (anc.pitchCap !== null) {
    pitch = anc.pitchCap
    sStart = anc.sStartCap
    by = PHASE_SOURCE.CAPS_BOTH
  } else if (anc.sStartCap !== null) {
    sStart = anc.sStartCap
    by = anc.useRed ? PHASE_SOURCE.CAP_RED : PHASE_SOURCE.CAP_BLUE
  } else if (gaps && (gaps.ok || gaps.weak)) {
    /* v2.1：弱证据（残差超限）也进得来；m0 依赖 sPrior 取整，这里用 ±1 三个
     * 候选中条纹目标最低的那个，把整数模糊消掉。 */
    if (gaps.sStart === null || gaps.sStart === undefined) {
      notes.push('gaps-no-origin')
    } else {
      pitch = gaps.pitch ? gaps.pitch : model.pitch
      sStart = gaps.sStart
      by = PHASE_SOURCE.GAPS
      if (gaps.weak) notes.push('gaps-weak')
    }
  } else {
    /* 兜底：黑帽与缝位都不可用时，直接按「框内竖条纹最小」搜相位。
     * 故意错半格时 14 格平均 innerAmp 会从 ~5 跳到 21~77。
     * 判据从「绝对门」改成「相对模型相位有实质改善」，因为整尺偏半个量级时
     * 任何相位的绝对分都高过 0.06·vWhite。窗 ±1.4 ws 由 fallbackScan 内部处理。 */
    const srch = fallbackScan(model, ws, ctx)
    const limit = ctx.vWhite * THRESHOLDS.STRIPE_MEAN_RATIO
    fallback = {
      stepsWs: srch.steps,
      scores: srch.values,
      before: srch.before,
      best: srch.best,
      limit,
      rangeWs: srch.rangeWs
    }
    const adopt =
      srch.best <= limit ||
      (srch.before > 0 && srch.best < srch.before * THRESHOLDS.FALLBACK_ADOPT_RATIO)
    if (adopt && Math.abs(srch.dOpt) <= srch.rangeWs) {
      sStart = model.sStart + srch.dOpt * ws
      by = PHASE_SOURCE.STRIPES
      notes.push('fallback-stripes')
    } else {
      notes.push('keep-model-stripe-over-limit')
      const d0 = makeModelDecision(model, notes)
      d0.fallback = fallback
      return d0
    }
  }

  /* 交叉校验：只在「当前用的是黑帽解」时做。若已经选了缝心解，这条仲裁没有意义
   * （拿弱证据去复核强证据），只会在 notes 里留下误导性的 keep-caps。 */
  if (
    (by === PHASE_SOURCE.CAPS_BOTH ||
      by === PHASE_SOURCE.CAP_RED ||
      by === PHASE_SOURCE.CAP_BLUE) &&
    gaps &&
    gaps.ok &&
    anc.sStartCap !== null
  ) {
    const d = (gaps.sStart - anc.sStartCap) / ws
    conflictDeltaWs = d
    if (Math.abs(d) > THRESHOLDS.CONFLICT_WS) {
      conflict = true
      notes.push('conflict')
      const sCap = ctx.score(withPhase(model, { pitch, sStart: anc.sStartCap }))
      const sGap = ctx.score(withPhase(model, { pitch: gaps.pitch, sStart: gaps.sStart }))
      stripeScores = { caps: sCap, gaps: sGap }
      if (sGap < sCap * THRESHOLDS.ARBITRATE_RATIO) {
        pitch = gaps.pitch
        sStart = gaps.sStart
        by = PHASE_SOURCE.GAPS_ARBITRATED
        notes.push('arbitrate-gaps')
      } else {
        notes.push('keep-caps')
      }
    }
  }

  /* 护栏：修正量过大一律丢弃，保持模型结果 */
  const dS = sStart - model.sStart
  if (Math.abs(dS) > THRESHOLDS.MAX_SHIFT_WS * ws) {
    notes.push('guard-shift-too-large')
    const d0 = makeModelDecision(model, notes)
    d0.fallback = fallback
    d0.conflict = conflict
    d0.conflictDeltaWs = conflictDeltaWs
    d0.stripeScores = stripeScores
    return d0
  }

  /* 第三阶段（默认关闭）：用条纹目标抛光残余相位。
   * 该目标在正确相位附近只有几个灰度级的起伏，强行极小化会为了 2 个灰度级
   * 把原点推 0.1·ws，反而破坏黑帽自洽。默认只把它当验证/仲裁指标用。
   * v1 此处读的是不存在的 pl.after，导致这条分支从不生效；v2 用 best。 */
  let polish = null
  if (ctx.polish === true) {
    const N = THRESHOLDS.POLISH_STEPS
    const R = ctx.polishRange || DEFAULTS.polishRange
    const steps = []
    for (let i = -N; i <= N; i++) steps.push((R * i) / N)
    const anchor = withPhase(model, { pitch, sStart })
    const pl = sweepPhase(anchor, ws, steps, ctx)
    const adopted =
      pl.best < pl.before - THRESHOLDS.POLISH_ADOPT_IMPROVE &&
      Math.abs(pl.dOpt) <= THRESHOLDS.POLISH_ADOPT_WS
    polish = { dWs: pl.dOpt, before: pl.before, best: pl.best, adopted }
    if (adopted) {
      sStart = sStart + pl.dOpt * ws
      notes.push('polish-adopted')
    }
  }

  let conf
  if (by === PHASE_SOURCE.MODEL) conf = CONFIDENCE.LOW
  else if (by === PHASE_SOURCE.GAPS_ARBITRATED || by === PHASE_SOURCE.STRIPES) conf = CONFIDENCE.MEDIUM
  else conf = CONFIDENCE.HIGH

  return {
    by,
    pitch,
    sStart,
    conflict,
    conflictDeltaWs,
    stripeScores,
    fallback,
    polish,
    notes,
    confidence: conf,
    gapUsed: anc.gapUsed,
    suspect: {
      blue: !!(measurements.caps && measurements.caps.blue && measurements.caps.blue.suspect),
      red: !!(measurements.caps && measurements.caps.red && measurements.caps.red.suspect)
    }
  }
}

/** 把决策结果落到 lattice 上，得到最终格阵（不改原对象）。 */
function applyDecision(model, decision) {
  const dS = decision.sStart - model.sStartModel
  return withPhase(model, {
    pitch: decision.pitch,
    sStart: decision.sStart,
    phaseSource: decision.by,
    phaseShiftWs: dS / model.ws,
    pitchDeltaPct: (decision.pitch / model.pitchModel - 1) * 100
  })
}

/** 模型原样（refine=false 时用）。 */
function modelDecision(model) {
  return makeModelDecision(model, [])
}

/**
 * 后缀测量：留出验证量。全部是「最终格阵 vs 实测」的差，可直接用于报告。
 *
 * 注意 capResid：对**被采纳过的那一端**它是自洽检查；若两端都被采纳，
 * 则两个 capResid 必然为 0，此时只有 endGapWs 是独立证据。
 */
function measureResiduals(img, latFinal, measurements, ctx) {
  const ws = latFinal.ws
  const pitch = latFinal.pitch
  const gapW = pitch - ws
  const out = {
    capResidBlueWs: null,
    capResidRedWs: null,
    gapResidWs: null,
    endGapWs: { blue: null, red: null },
    stripeAfter: ctx.score(latFinal)
  }

  const caps = measurements.caps
  if (caps) {
    if (caps.blue && caps.blue.usable) {
      out.capResidBlueWs = (latFinal.sStart - gapW - caps.blue.edgePx) / ws
    }
    if (caps.red && caps.red.usable) {
      out.capResidRedWs =
        (latFinal.sStart + ctx.spec.cellCount * pitch - caps.red.edgePx) / ws
    }
  }

  const gaps = measurements.gaps
  if (gaps && gaps.seamsPx && gaps.seamsPx.length) {
    let mx = 0
    for (const g of gaps.seamsPx) {
      const m = rint((g + gapW / 2 - latFinal.sStart) / pitch)
      if (m < -1 || m > ctx.spec.cellCount + 1) continue
      const r = Math.abs(g - (latFinal.sStart - gapW / 2 + m * pitch))
      if (r > mx) mx = r
    }
    out.gapResidWs = mx / ws

    /* 端缝：分别找离两个端点预测位置最近的实测缝（须在半个节距内）。
     * 这直接对应「第 1 / 第 14 格与黑端之间的间隔是否等于小格之间的间隙」。 */
    const pick = (pred) => {
      let bi = -1
      let bd = 0.5 * pitch
      for (let i = 0; i < gaps.seamsPx.length; i++) {
        const dd = Math.abs(gaps.seamsPx[i] - pred)
        if (dd < bd) {
          bd = dd
          bi = i
        }
      }
      return bi < 0 ? null : (gaps.seamsPx[bi] - pred) / ws
    }
    out.endGapWs.blue = pick(latFinal.sStart - gapW / 2)
    out.endGapWs.red = pick(
      latFinal.sStart + ctx.spec.cellCount * pitch - gapW / 2
    )
  }
  return out
}

/* ============================================================================
 * 8. 层 4 —— 判决层（读像素，输出布尔 / 票数）
 * ==========================================================================*/

/**
 * 逐格 4 票：上/下紧贴黑槽（暗）、左/右是格间白缝（亮）。
 * 小格自身颜色任意（黄/橙/绿/褐/米/白），不能作判据；能判的是它周围的结构。
 * 任一证据失效（反光、角度）不影响其余，≥CELL_MIN_VOTES 即判该格可信。
 *
 * @returns {{votes:number, rgb:number[]}}
 */
function verifyCell(img, lat, code, vWhite, opts) {
  const ws = lat.ws
  const c = pointAt(lat, cellCenterS(lat, code))
  const half = ws / 2
  const gap = Math.max(2, lat.pitch - ws)
  const tDark = vWhite * THRESHOLDS.DARK_RATIO
  const tLight = vWhite * THRESHOLDS.LIGHT_RATIO

  const mUp = Math.max(2, rint(ws * THRESHOLDS.CELL_UP_OFF_WS))
  const up = [c[0] + lat.nx * -(half + mUp), c[1] + lat.ny * -(half + mUp)]
  const dn = [c[0] + lat.nx * (half + mUp), c[1] + lat.ny * (half + mUp)]

  const mSd = Math.max(2, gap * THRESHOLDS.CELL_SIDE_GAP_FRAC)
  const lf = [c[0] + lat.ux * -(half + mSd), c[1] + lat.uy * -(half + mSd)]
  const rt = [c[0] + lat.ux * (half + mSd), c[1] + lat.uy * (half + mSd)]

  const r = Math.max(1, rint(ws * THRESHOLDS.CELL_PROBE_R_WS))
  const vUp = meanV(img, up[0], up[1], r)
  const vDn = meanV(img, dn[0], dn[1], r)
  const vLf = meanV(img, lf[0], lf[1], r)
  const vRt = meanV(img, rt[0], rt[1], r)

  /* 格本体平均亮度。只在 relLight 时参与，取色窗口与 rgb 完全一致，
   * 所以开与不开都不会改变 rgb 的结果。 */
  const rb = Math.max(1, rint(ws * THRESHOLDS.CELL_BODY_R_WS))
  const useRel = opts.relLight === true
  const body = useRel ? meanV(img, c[0], c[1], rb) : 0

  /* 缝的「亮」：绝对阈值；relLight 时再给一条**局部对比**分支。
   * 阴影里全局阈值失效，但「缝比紧邻的格本体亮」依然成立。
   * 错位时格本体探针落到缝上（变亮）、缝探针落到格本体上（变暗），局部对比自然反转
   * ⇒ 这条分支不会在错位时误判。这个分支只放松缝的亮判据，不放松上/下的暗判据。 */
  const isGapL =
    vLf > tLight ||
    (useRel && vLf > body + THRESHOLDS.REL_LIGHT_D && vLf > body * THRESHOLDS.REL_LIGHT_R)
  const isGapR =
    vRt > tLight ||
    (useRel && vRt > body + THRESHOLDS.REL_LIGHT_D && vRt > body * THRESHOLDS.REL_LIGHT_R)

  let votes = 0
  if (vUp < tDark) votes++
  if (vDn < tDark) votes++
  if (isGapL) votes++
  if (isGapR) votes++

  return { votes, rgb: meanRGB(img, c[0], c[1], rb) }
}

/** G2：上/下两条三色条纹带必须都存在（在预测带状区域内统计彩色像素比例）。 */
function checkBands(img, lat, opts) {
  const band = THRESHOLDS.BAND_HALF_B * lat.B
  const off = THRESHOLDS.BAND_OFF_B * lat.B
  const stepD = Math.max(2, band / 6)
  const K = THRESHOLDS.BAND_SAMPLES
  let okUp = false
  let okDn = false

  for (const sgn of [-1, 1]) {
    let colored = 0
    let total = 0
    for (let k = 0; k < K; k++) {
      const s = lat.sBlue + ((lat.sRed - lat.sBlue) * k) / (K - 1)
      const base = pointAt(lat, s)
      for (let d = 0; d <= band; d += stepD) {
        const t = sgn * (off + d)
        const p = rgbaAt(img, base[0] + lat.nx * t, base[1] + lat.ny * t)
        if (!p) continue
        total++
        const mx = Math.max(p[0], p[1], p[2])
        const mn = Math.min(p[0], p[1], p[2])
        if (mx > THRESHOLDS.MASK_SUM_MIN && (mx - mn) / mx > THRESHOLDS.BAND_CHROMA_MIN) {
          colored++
        }
      }
    }
    const ratio = total ? colored / total : 0
    if (sgn < 0) okUp = ratio > THRESHOLDS.BAND_COLORED_MIN
    else okDn = ratio > THRESHOLDS.BAND_COLORED_MIN
  }
  return okUp && okDn
}

/** G3：蓝端外侧的黑区必须可见（采一点，必须比暗阈还暗）。 */
function checkCapEnd(img, lat, vWhite) {
  const gap = Math.max(2, lat.pitch - lat.ws)
  const s = lat.sStart - gap - THRESHOLDS.END_OFF_WS * lat.ws
  const p = pointAt(lat, s)
  const r = Math.max(1, rint(lat.ws * THRESHOLDS.END_R_WS))
  return meanV(img, p[0], p[1], r) < vWhite * THRESHOLDS.DARK_RATIO
}

/* ============================================================================
 * 9. 层 5 —— 产出层（纯几何变换 + 一次采样）
 * ==========================================================================*/

/**
 * 三色带分割：把格行上/下的两条彩色条纹，沿排列方向按主色切成段。
 * @returns {{up: Object, down: Object}}
 */
function splitBands(img, lat, opts) {
  const spec = opts.spec
  const off = THRESHOLDS.SPLIT_OFF_B * lat.B
  const sFrom = lat.sStart
  const sTo = lat.sStart + (spec.cellCount - 1) * lat.pitch + lat.ws
  const r = Math.max(1, rint(lat.ws * THRESHOLDS.SPLIT_R_WS))
  const N = THRESHOLDS.SPLIT_SAMPLES
  const minLen = THRESHOLDS.SPLIT_MIN_LEN_P * lat.pitch

  const out = {}
  for (const sgn of [-1, 1]) {
    const segs = []
    let cur = null
    for (let i = 0; i <= N; i++) {
      const s = sFrom + ((sTo - sFrom) * i) / N
      const base = pointAt(lat, s)
      const c = meanRGB(img, base[0] + lat.nx * sgn * off, base[1] + lat.ny * sgn * off, r)
      const name = classifyRGB(c)
      if (cur && cur.name === name) {
        cur.s1 = s
        cur.sum[0] += c[0]
        cur.sum[1] += c[1]
        cur.sum[2] += c[2]
        cur.n++
      } else {
        if (cur) segs.push(cur)
        cur = { name, s0: s, s1: s, sum: [c[0], c[1], c[2]], n: 1 }
      }
    }
    if (cur) segs.push(cur)

    const kept = []
    for (const sg of segs) {
      if (sg.s1 - sg.s0 < minLen) continue
      const pa = pointAt(lat, sg.s0)
      const pb = pointAt(lat, sg.s1)
      kept.push({
        color: sg.name,
        s0: sg.s0,
        s1: sg.s1,
        t: sgn * off,
        x0: pa[0] + lat.nx * sgn * off,
        y0: pa[1] + lat.ny * sgn * off,
        x1: pb[0] + lat.nx * sgn * off,
        y1: pb[1] + lat.ny * sgn * off,
        rgb: [
          rint(sg.sum[0] / sg.n),
          rint(sg.sum[1] / sg.n),
          rint(sg.sum[2] / sg.n)
        ]
      })
    }
    out[sgn < 0 ? 'up' : 'down'] = { side: sgn < 0 ? 'up' : 'down', t: sgn * off, segs: kept }
  }
  return out
}

/**
 * 构造裁剪区（＝输出截图的范围）：**6 个大色块 + 整条尺**。
 * P(s,t) 对 s、t 都线性 ⇒ 裁剪区是平行四边形 ⇒ 可用仿射变换精确裁出，不拉伸。
 *
 * v4：t 半宽从 1.2·B 放大到 3.2·B，并把 s 两端各外扩 CROP_S_PAD_B·B，
 * 使 6 个大色块整体落进框内（旧版只覆盖尺与上下两条三色带）。
 * 实测 6 块的 t ∈ ±2.86~2.95·B（理论 2.9B = 块心到尺心 2.4B + 半块 0.5B）；
 * s 在尺两端之外最少还剩 0.47B（最紧的 150053 / 133609）。
 *
 * 注意坐标系数：corners 在传入帧坐标系；cells/bands 在**裁剪图像素系**。
 * @returns {{coordSpace:string, w:number, h:number, corners:Point[],
 *            cells:Object[], bands:Object[]}}
 */
function buildCrop(lat, cells, bands, opts) {
  const spec = opts.spec
  const gap = Math.max(2, lat.pitch - lat.ws)
  const sPad = gap + lat.ws + THRESHOLDS.CROP_S_PAD_B * lat.B
  const sFrom = lat.sStart - sPad
  const sTo = lat.sStart + (spec.cellCount - 1) * lat.pitch + lat.ws + sPad
  const tHalf = THRESHOLDS.CROP_T_HALF_B * lat.B
  const w = Math.max(THRESHOLDS.CROP_MIN_PX, rint(sTo - sFrom))
  const h = Math.max(THRESHOLDS.CROP_MIN_PX, rint(2 * tHalf))

  const pt = (s, t) => {
    const b = pointAt(lat, s)
    return [b[0] + lat.nx * t, b[1] + lat.ny * t]
  }
  const corners = [pt(sFrom, -tHalf), pt(sTo, -tHalf), pt(sTo, tHalf), pt(sFrom, tHalf)]

  const map = (s, t) => [
    ((s - sFrom) / (sTo - sFrom)) * w,
    ((t + tHalf) / (2 * tHalf)) * h
  ]

  const cc = (cells || []).map((c) => {
    /* cells 对外只有 n（1 = 红端），内部 code 从蓝端数 */
    const code = spec.cellCount + 1 - c.n
    const p = map(cellCenterS(lat, code), 0)
    return { x: p[0], y: p[1], size: Math.max(2, lat.ws), votes: c.votes, ok: c.ok }
  })

  const bb = []
  for (const side of ['up', 'down']) {
    const bd = bands && bands[side]
    if (!bd) continue
    bb.push({
      side,
      segs: (bd.segs || []).map((sg) => {
        const a2 = map(sg.s0, sg.t)
        const b2 = map(sg.s1, sg.t)
        return { color: sg.color, x0: a2[0], y0: a2[1], x1: b2[0], y1: b2[1] }
      })
    })
  }

  return { coordSpace: 'crop', w, h, corners, cells: cc, bands: bb }
}

/**
 * 把 crop 指定的平行四边形真正裁成一张正视图像 —— 这就是「输出截图」本身。
 *
 * v4 新增。P(s,t) 对 s、t 都是线性的，所以裁剪区是**平行四边形**，
 * 用四点仿射就能精确取出，既不拉伸也不旋转。
 *
 * crop.corners 的顺序是 [ (sFrom,−tHalf), (sTo,−tHalf), (sTo,+tHalf), (sFrom,+tHalf) ]，
 * 对应输出图的 NW / NE / SE / SW。映射用**逆双线性**（u·v 交叉项），与 PIL QUAD
 * 的 8 系数解等价，因此与 Python 版 crop_to_image 逐像素同构。
 *
 * 注意：`frame` 的坐标系必须与 `crop.corners` 一致 —— 即传进来的应是那个
 * detectFrame 用的帧；若用 detectMarker（有降采样），corners 已被乘回原图尺度，
 * 此时应传原图帧。
 *
 * @param {Frame} frame
 * @param {Object} crop
 * @param {{fill:string, output?:Uint8ClampedArray}} [opts] fill='edge'（默认，越界取边）| 'black' | 'transparent'
 * @returns {Frame|null} RGBA 帧，尺寸 = crop.w × crop.h
 */
function cropToImage(frame, crop, opts) {
  if (!frame || !crop || !crop.corners) return null
  const o = opts || {}
  const w = Math.max(1, rint(crop.w))
  const h = Math.max(1, rint(crop.h))
  const c = crop.corners
  const nw = c[0]
  const ne = c[1]
  const se = c[2]
  const sw = c[3]
  const W = frame.width
  const H = frame.height
  const src = frame.data
  const stride = src.length / (W * H) // 3（RGB）或 4（RGBA）
  const out = o.output || new Uint8ClampedArray(w * h * 4)
  if (out.length !== w * h * 4) throw new Error('裁剪输出缓冲区尺寸无效')
  if (o.output) out.fill(0)
  const transparent = o.fill === 'transparent'
  const black = o.fill === 'black'

  for (let y = 0; y < h; y++) {
    const b = (y + 0.5) / h
    for (let x = 0; x < w; x++) {
      const a = (x + 0.5) / w
      /* 上边 NW→NE，下边 SW→SE，再按 b 插值 —— 逆双线性（含 u·v 交叉项） */
      const tx =
        (1 - b) * ((1 - a) * nw[0] + a * ne[0]) + b * ((1 - a) * sw[0] + a * se[0])
      const ty =
        (1 - b) * ((1 - a) * nw[1] + a * ne[1]) + b * ((1 - a) * sw[1] + a * se[1])

      const oi = (y * w + x) * 4
      if (tx < 0 || ty < 0 || tx >= W || ty >= H) {
        if (transparent) continue
        if (black) {
          out[oi + 3] = 255
          continue
        }
      }

      // corners 描述像素边界；Canvas/PIL 的像素中心在整数坐标 + 0.5。
      const sampleX = Math.max(0, Math.min(W - 1, tx - 0.5))
      const sampleY = Math.max(0, Math.min(H - 1, ty - 0.5))
      const x0 = Math.floor(sampleX)
      const y0 = Math.floor(sampleY)
      const fx = sampleX - x0
      const fy = sampleY - y0
      let x1 = x0 + 1
      let y1 = y0 + 1
      if (x1 > W - 1) x1 = W - 1
      if (y1 > H - 1) y1 = H - 1

      const i00 = (y0 * W + x0) * stride
      const i10 = (y0 * W + x1) * stride
      const i01 = (y1 * W + x0) * stride
      const i11 = (y1 * W + x1) * stride
      const w00 = (1 - fx) * (1 - fy)
      const w10 = fx * (1 - fy)
      const w01 = (1 - fx) * fy
      const w11 = fx * fy
      out[oi] = src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11
      out[oi + 1] =
        src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11
      out[oi + 2] =
        src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11
      out[oi + 3] = 255
    }
  }
  return { data: out, width: w, height: h }
}

/* ============================================================================
 * 10. 绘制（可选，把结果直接画进像素）
 * ==========================================================================*/

/**
 * 把 cellCount 个格框 + 6 个大块画进像素，全部纯白。
 * 修正 v1：按缓冲区自身坐标系绘制（v1 误用了 scaleX，一旦降采样就会画到画外）。
 */
function drawResult(frame, cells, blocks, lat) {
  const data = frame.data
  const W = frame.width
  const H = frame.height
  const lw = Math.max(2, rint(lat.ws / 14))
  const half = lat.ws / 2
  for (const b of blocks || []) {
    strokeBox(data, W, H, b.x, b.y, b.x + b.w, b.y + b.h, 1)
  }
  for (const c of cells || []) {
    strokeBox(data, W, H, c.x - half, c.y - half, c.x + half, c.y + half, lw)
  }
  return frame
}

function strokeBox(data, W, H, x0, y0, x1, y1, lw) {
  if (x1 < x0) { const t = x0; x0 = x1; x1 = t }
  if (y1 < y0) { const t = y0; y0 = y1; y1 = t }
  const a0 = rint(x0)
  const b0 = rint(y0)
  const a1 = rint(x1)
  const b1 = rint(y1)
  for (let t = 0; t <= lw; t++) {
    hLine(data, W, H, a0, a1, b0 + t)
    hLine(data, W, H, a0, a1, b1 - t)
    vLine(data, W, H, a0 + t, b0, b1)
    vLine(data, W, H, a1 - t, b0, b1)
  }
}

function hLine(data, W, H, x0, x1, y) {
  if (y < 0 || y >= H) return
  const xa = Math.max(0, x0)
  const xb = Math.min(W - 1, x1)
  for (let x = xa; x <= xb; x++) {
    const i = (y * W + x) * 4
    data[i] = 255
    data[i + 1] = 255
    data[i + 2] = 255
    data[i + 3] = 255
  }
}

function vLine(data, W, H, x, y0, y1) {
  if (x < 0 || x >= W) return
  const ya = Math.max(0, y0)
  const yb = Math.min(H - 1, y1)
  for (let y = ya; y <= yb; y++) {
    const i = (y * W + x) * 4
    data[i] = 255
    data[i + 1] = 255
    data[i + 2] = 255
    data[i + 3] = 255
  }
}

/* ============================================================================
 * 11. 层 6 —— 编排层与结果构造
 * ==========================================================================*/

/** 构造一个空结果（rejected 或未开始）。字段齐全，不留 undefined。 */
function makeResult(status, rejectReason, frameSize, opts) {
  return {
    version: 5,
    status,
    rejectReason: rejectReason || null,
    coordSpace: 'frame',
    scale: { x: 1, y: 1 },
    frameSize: frameSize || { w: 0, h: 0 },
    sourceSize: frameSize || { w: 0, h: 0 },
    blocks: [],
    lattice: null,
    latticeFinal: null,
    cells: [],
    cellSize: 0,
    bands: null,
    crop: null,
    drawn: null,
    gates: { g1: false, g2: false, g3: false },
    okCount: 0,
    meanStripeRatio: 0,
    debug: opts && opts.debug ? makeEmptyDebug() : null,
    elapsedMs: 0
  }
}

/** 诊断块的初始形状。字段齐全，避免使用方到处判 undefined。 */
function makeEmptyDebug() {
  return {
    thresholds: THRESHOLDS,
    spec: MARKER_SPEC,
    white: null,
    anchors: null,
    measurements: null,
    decision: null,
    residuals: null,
    stripe: null,
    timings: null
  }
}

/** 非法输入的统一出口。 */
function rejectInput(input, cfg) {
  const w = input && typeof input === 'object' ? input.width | 0 : 0
  const h = input && typeof input === 'object' ? input.height | 0 : 0
  const res = makeResult(STATUS.REJECTED, REJECT_REASON.BAD_INPUT, { w, h }, cfg)
  res.sourceSize = { w, h }
  return res
}

/* ----------------------------------------------------------------------------
 * detectFrame —— 在传入帧坐标系里跑完整链路
 * -------------------------------------------------------------------------- */

/**
 * @param {Frame} frame 已归一化
 * @param {Object} cfg 已解析的配置
 * @param {Object} scratch 实例级缓冲池
 * @returns {DetectionResult}
 */
function detectFrameCore(frame, cfg, scratch) {
  const t0 = Date.now()
  const ts = {}
  const spec = cfg.spec
  const size = { w: frame.width, h: frame.height }
  const res = makeResult(STATUS.OK, null, size, cfg)
  res.coordSpace = 'frame'
  res.frameSize = size
  res.sourceSize = size

  /* ---- 层 0：通道 ---- */
  let t = Date.now()
  const img = computeChannels(frame, scratch)
  ts.channels = Date.now() - t

  /* ---- 层 1：大色块 + 门禁 G1 ---- */
  t = Date.now()
  const blocks = findBigBlocks(img, { scratch })
  ts.blocks = Date.now() - t
  res.blocks = blocks

  if (blocks.length < 6) {
    res.status = STATUS.REJECTED
    res.rejectReason = REJECT_REASON.BLOCKS_LT_6
    res.elapsedMs = Date.now() - t0
    if (res.debug) res.debug.timings = ts
    return res
  }

  /* ---- 层 1：格点坐标系 ---- */
  t = Date.now()
  const model = buildLattice(blocks, cfg)
  ts.lattice = Date.now() - t
  if (!model) {
    res.status = STATUS.REJECTED
    res.rejectReason = REJECT_REASON.LATTICE_FAILED
    res.elapsedMs = Date.now() - t0
    if (res.debug) res.debug.timings = ts
    return res
  }

  const vWhite = estimateWhite(img)

  /* ---- 层 2：量测（前缀）---- */
  t = Date.now()
  let measurements = { caps: null, gaps: null }
  if (cfg.refine !== false) {
    const caps = cfg.useCap !== false ? measureAnchors(img, model, vWhite, cfg) : null
    const anc = capAnchors(caps, model)
    const gaps =
      cfg.useGap !== false ? measureGaps(img, model, vWhite, anc.sPrior, cfg) : null
    measurements = { caps, gaps }
  }
  ts.measure = Date.now() - t

  /* ---- 层 3：决策（纯逻辑，像素访问全部被关在 score 闭包里）---- */
  const ctx = {
    spec,
    vWhite,
    polish: cfg.polish === true,
    polishRange: cfg.polishRange,
    score: null
  }
  ctx.score = createStripeScorer(img, cfg)

  t = Date.now()
  const decision =
    cfg.refine === false ? modelDecision(model) : decidePhase(model, measurements, ctx)
  ts.decide = Date.now() - t
  const lat = applyDecision(model, decision)

  /* ---- 层 4：逐格 4 票 + 框内竖条纹 ---- */
  t = Date.now()
  const cells = []
  const ampLimit = vWhite * THRESHOLDS.STRIPE_AMP_RATIO
  for (let n = 1; n <= spec.cellCount; n++) {
    const code = spec.cellCount + 1 - n // 对外 n=1 是红端；内部 code=1 是蓝端
    const s = cellCenterS(lat, code)
    const p = pointAt(lat, s)
    const v = verifyCell(img, lat, code, vWhite, cfg)
    const st = cellStripe(img, lat, code, cfg)
    cells.push({
      n,
      s,
      x: p[0],
      y: p[1],
      size: lat.ws,
      votes: v.votes,
      ok: v.votes >= THRESHOLDS.CELL_MIN_VOTES,
      rgb: v.rgb,
      stripe: st
        ? {
            ampPx: st.innerAmpPx,
            atU: st.innerAtU,
            widthU: st.innerWidthU,
            edgeAmpPx: st.edgeAmpPx,
            flatPx: st.midFlatPx,
            limitPx: ampLimit,
            channel: st.innerChannel,
            ampLumPx: st.innerAmpLumPx,
            ampChromaPx: st.innerAmpChromaPx,
            /* clean=true ⇒ 框内没有明显竖条纹 ⇒ 这一格划分正确 */
            clean: st.innerAmpPx < ampLimit
          }
        : null
    })
  }
  ts.verify = Date.now() - t

  /* ---- 门禁 G2 / G3 + 成活率 ---- */
  const stripeMean = cells.length
    ? cells.reduce((a, c) => a + (c.stripe ? c.stripe.ampPx : 0), 0) / cells.length
    : 0
  const stripeLimit = vWhite * THRESHOLDS.STRIPE_MEAN_RATIO
  const g2 = checkBands(img, lat, cfg)
  const g3 = checkCapEnd(img, lat, vWhite)
  const okCount = cells.filter((c) => c.ok).length
  /* 条纹判据必须进 status。
   * 原因：格点整体平移时，verifyCell 的 4 票是相对判据（探针随格心一起平移），
   * 而格排沿 s 是周期 = 1 pitch 的周期性结构，平移半格/一格后探针仍落在
   * "上下暗 + 左右亮"的正确相对位置上 → okCount 照样满分。4 票检不出相位错。
   * cellStripe 测的是格子内部起伏，框一旦吃到缝内部立刻出现强竖条纹 → 敏感。
   * 实测真机：正常 0.017~0.026×vWhite；相位错 0.277~0.319（阈值 STRIPE_MEAN_RATIO=0.06）。
   * 条纹超标时格点不可信，必须降级，不能让满分的 okCount 掩盖它。 */
  const stripeOk = stripeMean < stripeLimit
  const status =
    g2 && g3 && stripeOk && okCount >= THRESHOLDS.OK_COUNT_MIN ? STATUS.OK : STATUS.DEGRADED

  /* ---- 层 5：三色带切段 + 裁剪区 ---- */
  t = Date.now()
  const bands = splitBands(img, lat, cfg)
  const crop = buildCrop(lat, cells, bands, cfg)
  ts.produce = Date.now() - t

  res.lattice = model
  res.latticeFinal = lat
  res.cells = cells
  res.cellSize = lat.ws
  res.bands = bands
  res.crop = crop
  res.gates = { g1: true, g2, g3 }
  res.okCount = okCount
  res.meanStripeRatio = vWhite ? stripeMean / vWhite : 0
  /* 条纹判据与相位几何一起带出来，便于真机诊断与连拍抖动分析 */
  res.stripe = { meanPx: stripeMean, limitPx: stripeLimit, ok: stripeOk }
  res.phaseGeom = { sStart: lat.sStart, pitch: lat.pitch, ws: lat.ws }
  res.status = status
  res.phaseConfidence = decision.confidence === undefined ? null : decision.confidence
  res.phaseNotes = (decision.notes || []).slice()

  /* ---- 层 2（后缀）：留出验证量 ---- */
  if (res.debug) {
    res.debug.white = vWhite
    res.debug.anchors = measurements.caps
    res.debug.measurements = measurements
    res.debug.decision = decision
    res.debug.residuals = measureResiduals(img, lat, measurements, ctx)
    res.debug.stripe = {
      meanPx: stripeMean,
      limitPx: stripeLimit,
      ok: stripeMean < stripeLimit
    }
    res.debug.timings = ts
  }
  res.elapsedMs = Date.now() - t0
  return res
}

/* ----------------------------------------------------------------------------
 * detectMarker —— 降采样后检测，并把几何输出缩回原图坐标系
 * -------------------------------------------------------------------------- */

function detectMarkerCore(frame, cfg, scratch) {
  // draw=true exposes the pixel buffer to callers, so only reuse it for detection-only runs.
  const ds = downsample(frame, cfg.maxDimension, cfg.draw ? null : scratch)
  const res = detectFrameCore(ds, cfg, scratch)
  const sx = frame.width / ds.width
  const sy = frame.height / ds.height

  /* 绘制必须发生在缩放之前 —— 画的是缓冲区自己的坐标系 */
  if (cfg.draw && res.status !== STATUS.REJECTED && res.latticeFinal) {
    drawResult(ds, res.cells, res.blocks, res.latticeFinal)
    res.drawn = {
      data: ds.data,
      width: ds.width,
      height: ds.height,
      stride: ds.stride
    }
  }

  res.blocks = (res.blocks || []).map((b) => ({
    color: b.color,
    x: b.x * sx,
    y: b.y * sy,
    w: b.w * sx,
    h: b.h * sy,
    cx: b.cx * sx,
    cy: b.cy * sy,
    area: b.area
  }))

  res.cells = (res.cells || []).map((c) => ({
    n: c.n,
    s: c.s,
    x: c.x * sx,
    y: c.y * sy,
    size: c.size * sx,
    votes: c.votes,
    ok: c.ok,
    rgb: c.rgb,
    stripe: c.stripe
      ? {
          ampPx: c.stripe.ampPx,
          atU: c.stripe.atU,
          widthU: c.stripe.widthU,
          edgeAmpPx: c.stripe.edgeAmpPx,
          flatPx: c.stripe.flatPx,
          limitPx: c.stripe.limitPx,
          channel: c.stripe.channel,
          ampLumPx: c.stripe.ampLumPx,
          ampChromaPx: c.stripe.ampChromaPx,
          clean: c.stripe.clean
        }
      : null
  }))
  res.cellSize = res.cellSize * sx

  if (res.bands) {
    for (const side of ['up', 'down']) {
      const bd = res.bands[side]
      bd.segs = bd.segs.map((sg) => ({
        color: sg.color,
        s0: sg.s0,
        s1: sg.s1,
        t: sg.t,
        x0: sg.x0 * sx,
        y0: sg.y0 * sy,
        x1: sg.x1 * sx,
        y1: sg.y1 * sy,
        rgb: sg.rgb
      }))
    }
  }

  if (res.crop) {
    res.crop.corners = res.crop.corners.map((p) => [p[0] * sx, p[1] * sy])
  }

  /* lattice / latticeFinal 刻意不做缩放：s 是沿 u 的标量，scaleX ≠ scaleY 时
   * 缩放后的格点系不再自洽。要换算请用 scale 字段逐点转换。 */
  res.coordSpace = 'source'
  res.scale = { x: sx, y: sy }
  res.frameSize = { w: ds.width, h: ds.height }
  res.sourceSize = { w: frame.width, h: frame.height }
  return res
}

/* ----------------------------------------------------------------------------
 * 实例工厂
 * -------------------------------------------------------------------------- */

/**
 * 创建一个独立的检测器实例。每个实例持有自己的缓冲池，互不干扰，
 * 因此可以同时存在多个不同配置 / 不同分辨率的检测器。
 *
 * @param {Object} [overrides] 覆盖 DEFAULTS 中的任意字段
 * @returns {{spec:Object, thresholds:Object, defaults:Object, config:Object,
 *            detectFrame:Function, detectMarker:Function}}
 */
function createDetector(overrides) {
  const base = resolveOptions(overrides)
  const scratch = createScratch()
  return {
    spec: base.spec,
    thresholds: THRESHOLDS,
    defaults: DEFAULTS,
    config: base,
    /**
     * 在传入帧坐标系里检测，不做降采样、不做坐标缩放。
     * @param {Frame} frameInput
     * @param {Object} [options]
     * @returns {DetectionResult} coordSpace = 'frame'
     */
    detectFrame(frameInput, options) {
      const cfg = mergeOptions(base, options)
      const frame = normalizeFrame(frameInput)
      if (!frame) return rejectInput(frameInput, cfg)
      return detectFrameCore(frame, cfg, scratch)
    },
    /**
     * 降采样到 maxDimension（<=0 表示不降采样）后检测，并把几何输出缩回原图。
     * @param {Frame} frameInput
     * @param {Object} [options]
     * @returns {DetectionResult} coordSpace = 'source'
     */
    detectMarker(frameInput, options) {
      const cfg = mergeOptions(base, options)
      const frame = normalizeFrame(frameInput)
      if (!frame) return rejectInput(frameInput, cfg)
      return detectMarkerCore(frame, cfg, scratch)
    }
  }
}

/** 模块级共享实例，供 detectMarker / detectFrame 便捷函数复用。 */
const _shared = createDetector()

/**
 * @param {Frame} frame
 * @param {Object} [options]
 * @returns {DetectionResult}
 */
function detectMarker(frame, options) {
  return _shared.detectMarker(frame, options)
}

/**
 * @param {Frame} frame
 * @param {Object} [options]
 * @returns {DetectionResult}
 */
function detectFrame(frame, options) {
  return _shared.detectFrame(frame, options)
}

/* ============================================================================
 * 12. 导出
 * ==========================================================================*/

export { detectMarker, cropToImage, createDetector }
