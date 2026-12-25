/*
 * circuit.js — 元件模型 / 网表求解 / 仿真调度
 * ==================================================================
 * 设计原则
 *   1) 引脚严格对应真实封装：STC89C52 为 DIP-40，P0/P2 在实物上为倒序排布，
 *      这里按真实物理引脚号建模，学生接错即诊断报错。
 *   2) 网表 = (元件, 引脚) 的等价类（并查集）。导线只改变等价类，不改变引脚。
 *   3) 电平模型为"5V TTL + 准双向口"：
 *        · MCU 引脚 = 端口锁存值 & 外部拉低掩码（复用 cpu8051 的准双向模型）
 *        · 网络存在 GND 或"闭合到地"的器件 → 网络被强拉低
 *        · 网络接 VCC 且无器件拉低 → 网络为高
 *        · 其余（悬空）按 51 的内部弱上拉视为高
 *   4) 器件按固定时间片（默认 20µs 仿真时间）刷新，兼顾性能与动态扫描类
 *      实验（数码管 1kHz 扫描）的可见性。
 */

// ---------------------------------------------------------------- 引脚定义
// 每个引脚：name(逻辑名) num(物理引脚号) dx,dy(相对元件原点的格数) side(引线方向)
// kind:  p=无源  i=输入  o=输出  io=双向  pwr=电源  gnd=地
const p = (name, num, dx, dy, side, kind = 'p', alt = '') => ({ name, num, dx, dy, side, kind, alt });

/** STC89C52RC / STC89C51RC  DIP-40（物理引脚号 1..40，逆时针） */
/*
 * 模拟量降频：refresh（约每 18 机器周期一次，运行中可达 5 万次/秒）里全量跑
 * DAC/运放/探头/示波器采样会把主线程拖垮（Map 反复 clear/set + 遍历 + 闭包，
 * 实测 1.5MB/s 的垃圾分配，长时间运行浏览器卡死）。模拟量不需要 5 万 Hz 分辨率：
 * 每 8 次 refresh 算一次（≈6.4kHz 采样），一段 8 秒延时波形仍有 5 万个点。
 * 采样点时间跨度同步为 SAMPLE_US = 19.6 × 8 ≈ 157µs（各处显示必须用这个常量）。
 */
export const ANALOG_EVERY = 8;
const OSC_CH_NAMES = ['CHA', 'CHB', 'CHC', 'CHD'];
export const SAMPLE_US = 19.6 * ANALOG_EVERY;
export const MCU_DIP40_PINS = [
  // 左列（自上而下 1..20）
  p('P1.0', 1, 0, 0, 'left'), p('P1.1', 2, 0, 1, 'left'), p('P1.2', 3, 0, 2, 'left'), p('P1.3', 4, 0, 3, 'left'),
  p('P1.4', 5, 0, 4, 'left'), p('P1.5', 6, 0, 5, 'left'), p('P1.6', 7, 0, 6, 'left'), p('P1.7', 8, 0, 7, 'left'),
  p('RST', 9, 0, 8, 'left', 'i'),
  p('P3.0', 10, 0, 9, 'left', 'io', 'RXD'),
  p('P3.1', 11, 0, 10, 'left', 'io', 'TXD'),
  p('P3.2', 12, 0, 11, 'left', 'io', 'INT0'),
  p('P3.3', 13, 0, 12, 'left', 'io', 'INT1'),
  p('P3.4', 14, 0, 13, 'left', 'io', 'T0'),
  p('P3.5', 15, 0, 14, 'left', 'io', 'T1'),
  p('P3.6', 16, 0, 15, 'left', 'io', 'WR'),
  p('P3.7', 17, 0, 16, 'left', 'io', 'RD'),
  p('XTAL2', 18, 0, 17, 'left', 'p'),
  p('XTAL1', 19, 0, 18, 'left', 'p'),
  p('GND', 20, 0, 19, 'left', 'gnd'),
  // 右列（自下而上 21..40）—— 注意 P0/P2 为倒序，是学生最易错之处
  p('P2.0', 21, 12, 19, 'right'), p('P2.1', 22, 12, 18, 'right'), p('P2.2', 23, 12, 17, 'right'), p('P2.3', 24, 12, 16, 'right'),
  p('P2.4', 25, 12, 15, 'right'), p('P2.5', 26, 12, 14, 'right'), p('P2.6', 27, 12, 13, 'right'), p('P2.7', 28, 12, 12, 'right'),
  p('PSEN', 29, 12, 11, 'right', 'o'),
  p('ALE', 30, 12, 10, 'right', 'o'),
  p('EA', 31, 12, 9, 'right', 'i'),
  p('P0.7', 32, 12, 8, 'right'), p('P0.6', 33, 12, 7, 'right'), p('P0.5', 34, 12, 6, 'right'), p('P0.4', 35, 12, 5, 'right'),
  p('P0.3', 36, 12, 4, 'right'), p('P0.2', 37, 12, 3, 'right'), p('P0.1', 38, 12, 2, 'right'), p('P0.0', 39, 12, 1, 'right'),
  p('VCC', 40, 12, 0, 'right', 'pwr')
];

const segPins = (commonName) => [
  p('a', 1, 0, 0, 'left'), p('b', 2, 0, 1, 'left'), p('c', 3, 0, 2, 'left'), p('d', 4, 0, 3, 'left'),
  p('e', 5, 0, 4, 'left'), p('f', 6, 0, 5, 'left'), p('g', 7, 0, 6, 'left'), p('dp', 8, 0, 7, 'left'),
  p(commonName, 9, 6, 8, 'bottom')
];

export const DEVICE_DEFS = {
  // ---------------------------------------------------------- MCU
  mcu: {
    label: 'STC89C52RC', category: 'microcontroller', w: 12, h: 20, isMcu: true,
    pins: MCU_DIP40_PINS,
    props: { model: 'STC89C52RC', fosc: 11059200, flash: 8192, xram: 512 }
  },
  mcu51: {
    label: 'STC89C51RC', category: 'microcontroller', w: 12, h: 20, isMcu: true,
    pins: MCU_DIP40_PINS,
    props: { model: 'STC89C51RC', fosc: 11059200, flash: 4096, xram: 128
    }
  },
  /*
   * IAP12C5A62S2 —— 上升沿光立方 WiFi 版原理图上的主控，引脚与 DIP-40 的 8051 完全兼容，
   * 所以直接复用 MCU_DIP40_PINS。差别只在：Flash/RAM 更大、出厂标称 22.1184MHz 晶振。
   * 注意：平台内核按标准 12T 时序仿真（与 STC89C52 同一套指令时序），
   * 实际 STC12C5A 是 1T 内核，同样的延时循环在实物上要快约 12 倍 —— 见对应实验的说明。
   */
  mcu12c5a: {
    label: 'IAP12C5A62S2', category: 'microcontroller', w: 12, h: 20, isMcu: true,
    pins: MCU_DIP40_PINS,
    props: { model: 'IAP12C5A62S2', fosc: 22118400, flash: 61440, xram: 1280 }
  },

  // ---------------------------------------------------------- 无源元件
  resistor: {
    label: '电阻', category: 'passive', w: 4, h: 2,
    pins: [p('1', 1, 0, 0, 'left'), p('2', 2, 4, 0, 'right')],
    props: { ohm: 220, text: '220Ω' }
  },
  /*
   * 滑动变阻器（电位器）：两端 1/2 + 滑动端 W。
   * 样式参考 Multisim：电阻体上有一只斜向滑臂，旁边一条可拖拽的百分比条。
   * pct 为滑臂位置（0~100%），有效阻值 = ohm × pct / 100（用于标注与教学讨论）。
   * 平台仿真按逻辑电平建模，阻值不参与模拟量计算（与普通电阻一致）。
   */
  pot: {
    label: '滑动变阻器', category: 'passive', w: 8, h: 5,
    pins: [p('1', 1, 0, 2, 'left'), p('2', 2, 8, 2, 'right'), p('W', 3, 4, 0, 'top')],
    props: { ohm: 1000, pct: 50, text: '1kΩ 50%' }
  },
  resistor_net: {
    label: '排阻', category: 'passive', w: 3, h: 8,
    pins: [p('COM', 1, 0, 0, 'left'), p('R1', 2, 3, 1, 'right'), p('R2', 3, 3, 2, 'right'),
    p('R3', 4, 3, 3, 'right'), p('R4', 5, 3, 4, 'right'), p('R5', 6, 3, 5, 'right'),
    p('R6', 7, 3, 6, 'right'), p('R7', 8, 3, 7, 'right'), p('R8', 9, 3, 8, 'right')],
    props: { ohm: 1000, count: 8, text: '' }
  },
  capacitor: {
    label: '电容', category: 'passive', w: 3, h: 2,
    pins: [p('1', 1, 0, 0, 'left'), p('2', 2, 3, 0, 'right')],
    props: { farad: 30e-12, text: '30pF' }
  },
  capacitor_pol: {
    label: '电解电容', category: 'passive', w: 3, h: 2,
    pins: [p('+', 1, 0, 0, 'left'), p('-', 2, 3, 0, 'right')],
    props: { farad: 10e-6, text: '10µF' }
  },
  /*
   * 可调电容（可变电容）：两端 1/2，电容量可在 0~100% 间连续调节。
   * 样式与滑动变阻器一致：电容极板 + 斜向调节箭头 + 可拖拽百分比条。
   * pct 为调节位置（0~100%），有效容值 = farad × pct / 100（用于标注与教学讨论）。
   * 平台仿真按逻辑电平建模，容值不参与模拟量计算（与普通电容一致）。
   */
  capvar: {
    label: '可调电容', category: 'passive', w: 8, h: 5,
    pins: [p('1', 1, 0, 2, 'left'), p('2', 2, 8, 2, 'right')],
    props: { farad: 100e-12, pct: 50, text: '100pF 50%' }
  },
  inductor: {
    label: '电感', category: 'passive', w: 4, h: 2,
    pins: [p('1', 1, 0, 0, 'left'), p('2', 2, 4, 0, 'right')],
    props: { henry: 1e-3, text: '1mH' }
  },
  crystal: {
    label: '晶振', category: 'passive', w: 4, h: 2,
    pins: [p('1', 1, 0, 0, 'left'), p('2', 2, 4, 0, 'right')],
    props: { hz: 11059200, text: '11.0592MHz' }
  },

  // ---------------------------------------------------------- 二极管类
  led: {
    label: '发光二极管', category: 'diode', w: 3, h: 3,
    pins: [p('A', 1, 0, 1, 'left'), p('K', 2, 3, 1, 'right')],
    props: { color: 'red', vf: 1.8 },
    sim: 'led'
  },
  /* 紧凑型：高度 1 格，用于 P1 这类 1 格间距的引脚直排（流水灯） */
  led_s: {
    label: 'LED（小）', category: 'diode', w: 3, h: 1,
    pins: [p('A', 1, 0, 0, 'left'), p('K', 2, 3, 0, 'right')],
    props: { color: 'red', vf: 1.8 },
    sim: 'led'
  },
  resistor_s: {
    label: '电阻（小）', category: 'passive', w: 4, h: 1,
    pins: [p('1', 1, 0, 0, 'left'), p('2', 2, 4, 0, 'right')],
    props: {},
    sim: 'resistor'
  },
  diode: {
    label: '二极管', category: 'diode', w: 3, h: 3,
    pins: [p('A', 1, 0, 1, 'left'), p('K', 2, 3, 1, 'right')],
    props: { vf: 0.7 },
    sim: 'led'
  },

  // ---------------------------------------------------------- 数码管
  seg7: {
    label: '数码管(共阴)', category: 'display', w: 6, h: 9,
    pins: segPins('COM'),
    props: { type: 'cc', text: '共阴' },
    sim: 'seg7'
  },
  seg7_ca: {
    label: '数码管(共阳)', category: 'display', w: 6, h: 9,
    pins: segPins('COM'),
    props: { type: 'ca', text: '共阳' },
    sim: 'seg7'
  },
  seg7x4: {
    label: '四位数码管(扫描)', category: 'display', w: 11, h: 9,
    pins: [
      p('a', 1, 0, 0, 'left'), p('b', 2, 0, 1, 'left'), p('c', 3, 0, 2, 'left'), p('d', 4, 0, 3, 'left'),
      p('e', 5, 0, 4, 'left'), p('f', 6, 0, 5, 'left'), p('g', 7, 0, 6, 'left'), p('dp', 8, 0, 7, 'left'),
      p('D1', 9, 11, 0, 'right'), p('D2', 10, 11, 1, 'right'), p('D3', 11, 11, 2, 'right'), p('D4', 12, 11, 3, 'right')
    ],
    props: { type: 'cc', text: '共阴 4位' },
    sim: 'seg7x4'
  },

  // ---------------------------------------------------------- 指示与声
  buzzer: {
    label: '蜂鸣器', category: 'output', w: 4, h: 4,
    pins: [p('+', 1, 0, 1, 'left'), p('-', 2, 4, 1, 'right')],
    props: { type: 'active', text: '有源' },
    sim: 'buzzer'
  },
  buzzer_passive: {
    label: '蜂鸣器(无源)', category: 'output', w: 4, h: 4,
    pins: [p('1', 1, 0, 1, 'left'), p('2', 2, 4, 1, 'right')],
    props: { type: 'passive', text: '无源' },
    sim: 'buzzer'
  },
  speaker: {
    label: '扬声器', category: 'output', w: 4, h: 4,
    pins: [p('1', 1, 0, 1, 'left'), p('2', 2, 4, 1, 'right')],
    props: { type: 'passive' },
    sim: 'buzzer'
  },

  // ---------------------------------------------------------- 输入
  key: {
    label: '按键', category: 'input', w: 4, h: 4,
    pins: [p('1', 1, 0, 1, 'left'), p('2', 2, 4, 1, 'right')],
    props: { momentary: true },
    sim: 'key'
  },
  keypad4x4: {
    /*
     * 尺寸从 10×10 改为 12×10，引脚行号对齐到按键行的实际中心（2/4/6/8）。
     * 旧版引脚固定在 dy=0..3（最上面挤成四条线），而 R1..R4 的名字画在
     * 第 4 行附近，肉眼看到的就是"管脚和名字对不上、C1 还压在按键 A 上"。
     */
    label: '4×4 矩阵键盘', category: 'input', w: 12, h: 10,
    pins: [
      p('R1', 1, 0, 2, 'left'), p('R2', 2, 0, 4, 'left'), p('R3', 3, 0, 6, 'left'), p('R4', 4, 0, 8, 'left'),
      p('C1', 5, 12, 2, 'right'), p('C2', 6, 12, 4, 'right'), p('C3', 7, 12, 6, 'right'), p('C4', 8, 12, 8, 'right')
    ],
    props: { keys: '123A456B789C*0#D' },
    sim: 'keypad'
  },
  dipswitch: {
    // 高度 6→7：6 个开关按 12px 间距排，原来最下面一个会顶出外框
    label: '拨码开关(8位)', category: 'input', w: 8, h: 7,
    pins: [
      p('1', 1, 0, 1, 'left'), p('2', 2, 0, 2, 'left'), p('3', 3, 0, 3, 'left'), p('4', 4, 0, 4, 'left'),
      p('5', 5, 0, 5, 'left'), p('6', 6, 0, 6, 'left'),
      p('1b', 7, 8, 1, 'right'), p('2b', 8, 8, 2, 'right'), p('3b', 9, 8, 3, 'right'), p('4b', 10, 8, 4, 'right'),
      p('5b', 11, 8, 5, 'right'), p('6b', 12, 8, 6, 'right')
    ],
    props: { value: 0 },
    sim: 'dipswitch'
  },

  // ---------------------------------------------------------- 电源 / 地
  vcc: {
    label: 'VCC (+5V)', category: 'power', w: 3, h: 4,
    pins: [p('VCC', 1, 1, 4, 'bottom', 'pwr')],
    props: {}
  },
  vcc12: {
    label: '电源 (+12V)', category: 'power', w: 3, h: 4,
    pins: [p('VCC', 1, 1, 4, 'bottom', 'pwr')],
    props: { volt: 12 }
  },
  vee12: {
    label: '电源 (-12V)', category: 'power', w: 3, h: 4,
    pins: [p('VCC', 1, 1, 4, 'bottom', 'pwr')],
    props: { volt: -12 }
  },
  gnd: {
    label: 'GND', category: 'power', w: 3, h: 4,
    pins: [p('GND', 1, 1, 0, 'top', 'gnd')],
    props: {}
  },

  // ---------------------------------------------------------- 显示模块
  /*
   * LCD1602 符号约定（第二版，改的理由写清楚，免得以后再改回去）：
   *   左边一列 = 全部"要去单片机"的信号：D0..D7、E、RS；
   *   顶边     = 电源：VDD、背光正极 A，朝上接 VCC；
   *   底边     = 地：VSS、对比度 V0、读写选择 RW、背光负极 K，朝下接 GND。
   *
   * 第一版把 6 个电源脚全塞在右边一列，结果是无论怎么摆，6 个 VCC/GND 符号
   * 都会互相压住（符号本身就有 3×4 格），或者某一根引线必须横穿别的符号。
   * 电源朝上、地朝下是原理图的老规矩：每个脚一根短竖线、一个符号，谁也不挡谁。
   * 信号全留左边，P0.4..P0.7 → D4..D7 四根线才能画成纯水平线。
   */
  lcd1602: {
    label: 'LCD1602', category: 'module', w: 16, h: 12,
    pins: [
      p('D0', 7, 0, 1, 'left', 'io'), p('D1', 8, 0, 2, 'left', 'io'),
      p('D2', 9, 0, 3, 'left', 'io'), p('D3', 10, 0, 4, 'left', 'io'),
      p('D4', 11, 0, 5, 'left', 'io'), p('D5', 12, 0, 6, 'left', 'io'),
      p('D6', 13, 0, 7, 'left', 'io'), p('D7', 14, 0, 8, 'left', 'io'),
      p('E', 6, 0, 9, 'left', 'i'), p('RS', 4, 0, 10, 'left', 'i'),
      p('VDD', 2, 4, 0, 'top', 'pwr'), p('A', 15, 12, 0, 'top', 'pwr'),
      p('VSS', 1, 2, 12, 'bottom', 'gnd'), p('V0', 3, 6, 12, 'bottom'),
      p('RW', 5, 10, 12, 'bottom', 'i'), p('K', 16, 14, 12, 'bottom', 'gnd')
    ],
    props: { cols: 16, rows: 2, addr: 0x27 },
    sim: 'lcd1602'
  },
  /* LCD12864：点阵液晶（ST7920 兼容）。教学按字符模式简化：4 行 × 16 字符，
   * 复用 HD44780 的并行时序（RS/RW/E + D0..D7），4 行 DDRAM。图形模式不在仿真范围。 */
  lcd12864: {
    label: 'LCD12864', category: 'module', w: 18, h: 13,
    pins: [
      p('D0', 7, 0, 1, 'left', 'io'), p('D1', 8, 0, 2, 'left', 'io'),
      p('D2', 9, 0, 3, 'left', 'io'), p('D3', 10, 0, 4, 'left', 'io'),
      p('D4', 11, 0, 5, 'left', 'io'), p('D5', 12, 0, 6, 'left', 'io'),
      p('D6', 13, 0, 7, 'left', 'io'), p('D7', 14, 0, 8, 'left', 'io'),
      p('E', 6, 0, 9, 'left', 'i'), p('RS', 4, 0, 10, 'left', 'i'),
      p('RW', 5, 0, 11, 'left', 'i'), p('PSB', 15, 0, 12, 'left', 'i'),
      p('VDD', 2, 6, 0, 'top', 'pwr'), p('A', 19, 14, 0, 'top', 'pwr'),
      p('VSS', 1, 4, 13, 'bottom', 'gnd'), p('V0', 3, 9, 13, 'bottom'),
      p('K', 20, 14, 13, 'bottom', 'gnd')
    ],
    props: { cols: 16, rows: 4 },
    sim: 'lcd1602'
  },
  oled12864: {
    label: 'OLED 0.96" I2C', category: 'module', w: 14, h: 8,
    pins: [p('GND', 1, 0, 0, 'left', 'gnd'), p('VCC', 2, 0, 1, 'left', 'pwr'),
    p('SCL', 3, 14, 2, 'right', 'i'), p('SDA', 4, 14, 3, 'right', 'io')],
    props: { addr: 0x3C },
    sim: 'i2cdev'
  },

  /*
   * 8×8 LED 点阵（"一个器件"表示，Proteus 风格）
   * 16 个脚全排在右边一列，正好对着单片机 P1（列）与 P3（行）两组端口：
   *   C1..C8 = 列（阳极），高电平点亮；
   *   R1..R8 = 行（阴极），低电平选中。
   * 全排一列的好处是 16 根线可以画成 16 条水平线，一根交叉都没有；
   * 实物点阵模块的 16 个脚也确实是排成一列的（1588BS 就是）。
   */
  matrix8x8: {
    label: '8×8 LED 点阵', category: 'display', w: 20, h: 17,
    /*
     * 引脚自下而上的编号是有意安排的：C8 在顶、C1 在底。
     * 这样 P1.0 恰好接 C8、P1.7 接 C1 —— 也就是"字节最高位 = 最左边一列"，
     * 与 PCtoLCD2002 等取模软件的默认约定（MSB 在左）一致。
     * 行同理：R1 在顶（第 0 行），P3.0 选中顶行。
     */
    pins: [
      p('C8', 8, 20, 0, 'right', 'io'), p('C7', 7, 20, 1, 'right', 'io'),
      p('C6', 6, 20, 2, 'right', 'io'), p('C5', 5, 20, 3, 'right', 'io'),
      p('C4', 4, 20, 4, 'right', 'io'), p('C3', 3, 20, 5, 'right', 'io'),
      p('C2', 2, 20, 6, 'right', 'io'), p('C1', 1, 20, 7, 'right', 'io'),
      p('R1', 9, 20, 9, 'right', 'io'), p('R2', 10, 20, 10, 'right', 'io'),
      p('R3', 11, 20, 11, 'right', 'io'), p('R4', 12, 20, 12, 'right', 'io'),
      p('R5', 13, 20, 13, 'right', 'io'), p('R6', 14, 20, 14, 'right', 'io'),
      p('R7', 15, 20, 15, 'right', 'io'), p('R8', 16, 20, 16, 'right', 'io')
    ],
    props: { size: 8, anode: 'col' },
    sim: 'matrix'
  },

  // ---------------------------------------------------------- 接口器件
  at24c02: {
    // 竖长方形（DIP-8 的样子），不再是正方形 —— 方形看起来像"一个框"，不像芯片
    // 8 脚 DIP：4 脚一排、间距 2 格，整体 7×8（比 40 脚单片机矮，符合实物比例）
    label: 'AT24C02 EEPROM (I2C)', category: 'module', w: 7, h: 8,
    pins: [
      p('A0', 1, 0, 1, 'left', 'i'), p('A1', 2, 0, 3, 'left', 'i'), p('A2', 3, 0, 5, 'left', 'i'), p('GND', 4, 0, 7, 'left', 'gnd'),
      p('SDA', 5, 7, 1, 'right', 'io'), p('SCL', 6, 7, 3, 'right', 'i'), p('WP', 7, 7, 5, 'right', 'i'), p('VCC', 8, 7, 7, 'right', 'pwr')
    ],
    props: { addr: 0xA0, size: 256 },
    sim: 'i2cdev'
  },
  /*
   * 74HC595 —— 8 位串入并出移位寄存器（DIP-16）。
   *
   * 符号形状采用"逻辑符号"：左边全是"要从单片机来"的控制脚，右边全是"往负载去"的输出脚，
   * 这样 MCU → 595 → LED 的连线全是短直线，不会绕着芯片绕一圈。
   * 但每个引脚都标注**DIP-16 的物理脚号**（见下方 num），与数据手册一一对应，
   * 学生照着面包板接线时看编号即可。
   *
   * 物理脚位（对照数据手册）：
   *   1 QB  2 QC  3 QD  4 QE  5 QF  6 QG  7 QH  8 GND
   *   9 QH' 10 /SRCLR 11 SRCLK 12 RCLK 13 /OE 14 SER 15 QA 16 VCC
   * 本平台的位序：st.out 的 bit0 = 最后移入的一位 = QA(Q0)，bit7 = QH(Q7)。
   */
  hc595: {
    label: '74HC595 移位寄存器 (SPI)', category: 'module', w: 11, h: 11,
    /*
     * 按 DIP-16 实物封装排引脚（左 1..8 自上而下、右 16..9 自上而下），
     * 与数据手册/教学挂图一致：学生对着芯片实物就能找到脚。
     * 高度留出 3 行（y=8..10）放型号与当前输出值，避免文字压到中间几行的引脚名上。
     * alt 里放"中文功能名"，只取 2~3 个字，长了会挤到对面一路的名字上。
     */
    pins: [
      // 左列：输出 QB..QH + GND
      p('Q1', 1, 0, 0, 'left', 'o', 'QB'),
      p('Q2', 2, 0, 1, 'left', 'o', 'QC'),
      p('Q3', 3, 0, 2, 'left', 'o', 'QD'),
      p('Q4', 4, 0, 3, 'left', 'o', 'QE'),
      p('Q5', 5, 0, 4, 'left', 'o', 'QF'),
      p('Q6', 6, 0, 5, 'left', 'o', 'QG'),
      p('Q7', 7, 0, 6, 'left', 'o', 'QH'),
      p('GND', 8, 0, 7, 'left', 'gnd', '地'),
      // 右列：VCC、QA、串行输入与时钟
      p('VCC', 16, 11, 0, 'right', 'pwr', '电源'),
      p('Q0', 15, 11, 1, 'right', 'o', 'QA'),
      p('DS', 14, 11, 2, 'right', 'i', 'SER'),
      p('OE', 13, 11, 3, 'right', 'i', '使能'),
      p('STCP', 12, 11, 4, 'right', 'i', '锁存'),
      p('SHCP', 11, 11, 5, 'right', 'i', '移位'),
      p('MR', 10, 11, 6, 'right', 'i', '复位'),
      p('Q7S', 9, 11, 7, 'right', 'o', '级联')
    ],
    props: { model: '74HC595' },
    sim: 'hc595'
  },

  ds1302: {
    label: 'DS1302 实时时钟', category: 'module', w: 7, h: 8,
    pins: [p('VCC2', 1, 0, 1, 'left', 'pwr'), p('X1', 2, 0, 3, 'left'), p('X2', 3, 0, 5, 'left'), p('GND', 4, 0, 7, 'left', 'gnd'),
    p('CE', 5, 7, 1, 'right', 'i'), p('I/O', 6, 7, 3, 'right', 'io'), p('SCLK', 7, 7, 5, 'right', 'i'), p('VCC1', 8, 7, 7, 'right')],
    props: {}, sim: 'none'
  },

  // ---------------------------------------------------------- 电子管类
  npn: {
    label: 'NPN 三极管', category: 'transistor', w: 5, h: 5,
    pins: [p('B', 1, 0, 2, 'left', 'i'), p('C', 2, 5, 0, 'right', 'o'), p('E', 3, 5, 4, 'right', 'gnd')],
    props: { hfe: 100 }, sim: 'npn'
  },
  pnp: {
    label: 'PNP 三极管', category: 'transistor', w: 5, h: 5,
    pins: [p('B', 1, 0, 2, 'left', 'i'), p('C', 2, 5, 4, 'right', 'gnd'), p('E', 3, 5, 0, 'right', 'o')],
    props: { hfe: 100 }, sim: 'npn'
  },

  // ---------------------------------------------------------- 虚拟仪器
  probe: {
    label: '逻辑探针', category: 'instrument', w: 5, h: 3,
    pins: [p('IN', 1, 0, 1, 'left', 'i')],
    props: { channel: 0, label: 'CH' }, sim: 'probe'
  },
  uart_term: {
    label: '虚拟串口终端', category: 'instrument', w: 10, h: 6,
    pins: [p('RXD', 1, 0, 1, 'left', 'i'), p('TXD', 2, 0, 2, 'left', 'o'), p('GND', 3, 0, 3, 'left', 'gnd')],
    props: { baud: 9600 }, sim: 'uartterm'
  },

  /*
   * ---------------------------------------------------------- 模拟电路器件
   * DAC0832 / UA741 / 稳压二极管 / 示波器模拟探头。
   *
   * 建模口径（教学级简化，详见 docs/logs/迭代日志.md 本阶段说明）：
   *   · DAC 直接给出"数字码 → 电压"的结果（内部 Rfb 完成 I/V 转换）：
   *     输出脚电压 = -(Vref × code) / 256，code = DI0..DI7 组成的整数。
   *     真实器件是电流输出 + 外部 I/V 运放，这里合并成电压输出，便于课堂演示
   *     "逐点写入数字量 → 阶梯状的模拟波形"这一核心认知，不模拟逐位电流分配。
   *   · 运放按反相(inv)/同相(noninv)/跟随(buffer)三种配置的行为模型计算，
   *     输出饱和到 ±Vsat（默认 ±12V，对应单/双电源供电的典型值）。
   *   · 稳压管对所在节点做钳位：电压超过稳压值 vz 的部分被"吃掉"，
   *     用于演示"输出电压被限幅削顶"。
   *   · 模拟量存于独立的 analogNets（网表索引 → 电压），与数字电平互不干扰；
   *     每轮仿真在所有器件刷新之后统一求解一遍，探头采样后由示波器面板绘制。
   */
  dac0832: {
    /* 严格按 DIP-20 物理脚位（与数据手册/教材参考图一致）：
     * 左侧自上而下 1(CS) 2(WR1) 3(GND) 4(DI3) 5(DI2) 6(DI1) 7(DI0) 8(VREF) 9(Rfb) 10(GND)；
     * 右侧自上而下 20(VCC) 19(ILE) 18(WR2) 17(XFER) 16(DI4) 15(DI5) 14(DI6) 13(DI7) 12(IOUT2) 11(IOUT1)。
     * 序号与位置一一对应，绝不为"少交叉"重排数据线——仿真按引脚名读，不受位置影响。 */
    label: 'DAC0832', category: 'module', w: 10, h: 11,
    pins: [
      /* 左列：物理脚 1~10 */
      p('CS', 1, 0, 0, 'left', 'i', 'activeLow'), p('WR1', 2, 0, 1, 'left', 'i', 'activeLow'),
      p('AGND', 3, 0, 2, 'left', 'gnd'), p('DI3', 4, 0, 3, 'left', 'i'),
      p('DI2', 5, 0, 4, 'left', 'i'), p('DI1', 6, 0, 5, 'left', 'i'),
      p('DI0', 7, 0, 6, 'left', 'i'), p('VREF', 8, 0, 7, 'left', 'pwr'),
      p('Rfb', 9, 0, 8, 'left'), p('DGND', 10, 0, 9, 'left', 'gnd'),
      /* 右列：物理脚 20~11 */
      p('VCC', 20, 10, 0, 'right', 'pwr'), p('ILE', 19, 10, 1, 'right', 'i', 'activeLow'),
      p('WR2', 18, 10, 2, 'right', 'i', 'activeLow'), p('XFER', 17, 10, 3, 'right', 'i', 'activeLow'),
      p('DI4', 16, 10, 4, 'right', 'i'), p('DI5', 15, 10, 5, 'right', 'i'),
      p('DI6', 14, 10, 6, 'right', 'i'), p('DI7', 13, 10, 7, 'right', 'i'),
      p('IOUT2', 12, 10, 8, 'right'), p('IOUT1', 11, 10, 9, 'right')
    ],
    props: { vref: 5 }, sim: 'dac0832'
  },
  opamp741: {
    /* 管脚排列与 Proteus/教材图一致：左侧 3(IN+) 在上、2(IN−) 在下，6(OUT) 右顶点；
       7(V+) 顶、4(V−)/1(OA)/5(OB) 在底部（1、5 为调零/偏置脚）；8 空脚不画。 */
    label: 'UA741 运放', category: 'module', w: 8, h: 6,
    pins: [
      p('IN+', 3, 0, 2, 'left', 'i'), p('IN-', 2, 0, 4, 'left', 'i'),
      p('OUT', 6, 8, 3, 'right', 'o'),
      p('V+', 7, 4, 0, 'top', 'pwr'),
      p('V-', 4, 2.5, 6, 'bottom', 'pwr'),
      p('OA', 1, 4.5, 6, 'bottom'), p('OB', 5, 6.5, 6, 'bottom')
    ],
    props: { mode: 'inv', gain: 1, vsat: 12 }, sim: 'opamp'
  },
  adc0808: {
    /* 引脚按 DIP-28 实物排布：左列 1(IN3)~14(D1)，右列 28(IN2)~15(D2)。
       ADDA/B/C(25/24/23)+ALE(22) 选通 IN0~IN7，START(6) 下降沿启动转换，
       EOC(7) 转换结束拉高，OE(9) 高电平开放三态输出 D0~D7。
       模型简化：转换在 START 后固定延时完成，CLK 仅作输入不参与时序。 */
    label: 'ADC0808', category: 'module', w: 10, h: 16,
    pins: [
      p('IN3', 1, 0, 0, 'left', 'a'), p('IN4', 2, 0, 1, 'left', 'a'), p('IN5', 3, 0, 2, 'left', 'a'),
      p('IN6', 4, 0, 3, 'left', 'a'), p('IN7', 5, 0, 4, 'left', 'a'),
      p('START', 6, 0, 5, 'left', 'i'), p('EOC', 7, 0, 6, 'left', 'o'), p('D3', 8, 0, 7, 'left', 'o'),
      p('OE', 9, 0, 8, 'left', 'i'), p('CLK', 10, 0, 9, 'left', 'i'), p('VCC', 11, 0, 10, 'left', 'pwr'),
      p('VREF+', 12, 0, 11, 'left', 'pwr'), p('GND', 13, 0, 12, 'left', 'gnd'), p('D1', 14, 0, 13, 'left', 'o'),
      p('IN2', 28, 10, 0, 'right', 'a'), p('IN1', 27, 10, 1, 'right', 'a'), p('IN0', 26, 10, 2, 'right', 'a'),
      p('ADDA', 25, 10, 3, 'right', 'i'), p('ADDB', 24, 10, 4, 'right', 'i'), p('ADDC', 23, 10, 5, 'right', 'i'),
      p('ALE', 22, 10, 6, 'right', 'i'), p('D7', 21, 10, 7, 'right', 'o'), p('D6', 20, 10, 8, 'right', 'o'),
      p('D5', 19, 10, 9, 'right', 'o'), p('D4', 18, 10, 10, 'right', 'o'),
      p('D0', 17, 10, 11, 'right', 'o'), p('VREF-', 16, 10, 12, 'right', 'pwr'), p('D2', 15, 10, 13, 'right', 'o')
    ],
    props: { vref: 5 }, sim: 'adc0808'
  },
  oscillo: {
    /* 示波器（仪器器件）：4 路通道输入 + 地。仿真中每刷新周期采样各通道引脚电压，
       双击器件在浮动窗口中查看波形（时基/电压档/触发/自适应均可调）。 */
    label: '示波器', category: 'instrument', w: 16, h: 12,
    pins: [
      p('CHA', 1, 0, 2, 'left', 'a'), p('CHB', 2, 0, 5, 'left', 'a'),
      p('CHC', 3, 0, 8, 'left', 'a'), p('CHD', 4, 0, 10, 'left', 'a'),
      p('GND', 5, 0, 9, 'left', 'gnd')
    ],
    props: {}, sim: 'oscillo'
  },
  zener: {
    label: '稳压二极管', category: 'diode', w: 3, h: 2,
    pins: [p('A', 1, 0, 1, 'left'), p('K', 2, 3, 1, 'right')],
    props: { vz: 9.1, text: '9.1V' }, sim: 'zener'
  },
  scopech: {
    label: '示波器探头', category: 'instrument', w: 3, h: 2,
    pins: [p('IN', 1, 0, 1, 'left', 'i')],
    props: { ch: 0, label: 'A' }, sim: 'scopech'
  },

  /*
   * 接线端子（Proteus Terminal）：实心圆点表示"网络在此引出"。
   * 与 junction（交叉结点）不同：端子可放在任意位置、本身就是连线端点，
   * 用于标注 P20~P27 这类排针/接口，或给一段网络命名。不参与仿真。
   */
  /* 接线端子做紧凑：本体高 1 格（原 2 格）、引脚落在左上角 (0,0)，
   * 这样从连续引脚（间距 1 格）引出的端子能紧贴排列在同一列，导线水平等长、不拐弯。 */
  terminal: {
    label: '接线端子', category: 'power', w: 2, h: 1,
    pins: [p('T', 1, 0, 0, 'left', 'i')],
    props: { text: '' }, sim: 'none',
    /* 端子不允许从元件库/右键菜单自由放置：只能通过"连线工具点引脚→点空白"创建，
     * 保证每个端子都连着导线，移动时导线跟随，不会留下悬空端子。 */
    noPalette: true
  }
};

export const CATEGORIES = [
  { id: 'microcontroller', label: '单片机' },
  { id: 'display', label: '显示器件' },
  { id: 'output', label: '输出器件' },
  { id: 'input', label: '输入器件' },
  { id: 'module', label: '模块/接口' },
  { id: 'passive', label: '无源元件' },
  { id: 'diode', label: '二极管' },
  { id: 'transistor', label: '三极管' },
  { id: 'power', label: '电源' },
  { id: 'instrument', label: '虚拟仪器' }
];

/*
 * ---------------------------------------------------------------- 端口命名
 * 接线端子可以绑定到任意器件的任意引脚。端口名统一用「器件前缀 + 物理脚号」：
 *   DAC17（DAC0832 的 17 脚）/ LCD4 / 59511 / EEPROM5 / OP6 …
 * 单片机沿用 P0.6 口径不变。同类多实例用「前缀+实例号-脚号」区分，
 * 如第二个 DAC 的 17 脚为 DAC2-17，避免同型号芯片端口撞名。
 */
export const PORT_PREFIX = {
  mcu: '', mcu51: '', mcu12c5a: '',
  resistor: 'R', resistor_net: 'RN', resistor_s: 'R', pot: 'RV',
  capacitor: 'C', capacitor_pol: 'C', capvar: 'CV', inductor: 'L', crystal: 'XTAL',
  led: 'LED', led_s: 'LED', diode: 'D', zener: 'DZ',
  seg7: 'SEG', seg7_ca: 'SEG', seg7x4: 'SEG',
  buzzer: 'BUZ', buzzer_passive: 'BUZ', speaker: 'SPK',
  key: 'KEY', keypad4x4: 'KEY', dipswitch: 'SW',
  vcc: '', vcc12: 'PWR12', vee12: 'NEG12', gnd: '',
  lcd1602: 'LCD', lcd12864: 'LCD', oled12864: 'OLED', matrix8x8: 'MAT',
  at24c02: 'EEPROM', hc595: '595', ds1302: 'RTC',
  npn: 'Q', pnp: 'Q',
  probe: 'PROBE', uart_term: 'UART',
  dac0832: 'DAC', opamp741: 'OP', adc0808: 'ADC',
  oscillo: 'SCOPE', scopech: 'CH',
  terminal: ''
};
const portBaseOf = (type) => {
  if (Object.prototype.hasOwnProperty.call(PORT_PREFIX, type)) return PORT_PREFIX[type];
  return (DEVICE_DEFS[type]?.label || 'U').replace(/[^A-Za-z0-9]/g, '').slice(0, 6) || 'U';
};
const pinSlug = (name) => String(name ?? '').replace(/[^A-Za-z0-9_.+\-]/g, '') || 'PIN';

/** 某元件某引脚的端口名 = 器件前缀 + 物理脚号；ordinal 为同类器件放置序号（1 起）。
 *  例：DAC0832 的 XFER(17 脚) → DAC17；第二片 DAC 的 17 脚 → DAC2-17。 */
export function devicePortName(part, pinIdx, ordinal = 1) {
  const def = DEVICE_DEFS[part?.type];
  const pd = def?.pins?.[pinIdx];
  if (!def || !pd) return '';
  if (def.isMcu) return pd.name;                    // 单片机保持 P0.6 口径不变
  const base = portBaseOf(part.type);
  const num = String(pd.num ?? (pinIdx + 1));        // 物理脚号，如 17
  if (!base) return num;                            // 无前缀器件（电源/地）直接用脚号
  return ordinal > 1 ? `${base}${ordinal}-${num}` : `${base}${num}`;
}

/** 图中所有非端子元件的端口名表：Map<partId, string[]>，按引脚序号排列。 */
export function devicePortNames(components) {
  const counts = new Map();
  const map = new Map();
  for (const c of components || []) {
    if (!c || c.type === 'terminal' || !DEVICE_DEFS[c.type]) continue;
    const base = portBaseOf(c.type);
    const n = (counts.get(base) || 0) + 1;
    counts.set(base, n);
    map.set(c.id, DEVICE_DEFS[c.type].pins.map((_, i) => devicePortName(c, i, n)));
  }
  return map;
}

/** 引脚角色中文名，供端子属性面板的引脚下拉框显示。 */
export const PIN_ROLE_LABEL = {
  i: '输入', o: '输出', io: '双向', p: '无源', pwr: '电源', gnd: '地', a: '模拟'
};

// ---------------------------------------------------------------- 网表（并查集）
export class Netlist {
  constructor() { this.parent = new Map(); this.reset(); }
  reset() { this.parent.clear(); this.nets = []; }
  key(compId, pinIdx) { return compId + '#' + pinIdx; }
  find(k) {
    if (!this.parent.has(k)) this.parent.set(k, k);
    let r = k;
    while (this.parent.get(r) !== r) r = this.parent.get(r);
    while (this.parent.get(k) !== r) { const n = this.parent.get(k); this.parent.set(k, r); k = n; }
    return r;
  }
  union(a, b) {
    const ra = this.find(a), rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
  /** 由元件列表与导线列表构建网表；返回 { nets, pinNet }
   *  junctions 为接线结点 [{x,y}]：落在同一结点上的导线视为相连（Proteus 风格）。 */
  build(components, wires, junctions = []) {
    this.reset();
    for (const c of components) {
      const def = DEVICE_DEFS[c.type]; if (!def) continue;
      for (let i = 0; i < def.pins.length; i++) this.find(this.key(c.id, i));
    }
    const segsOf = (w) => (w.segments ? w.segments() : []);
    for (const w of wires) {
      if (!w.a || !w.b) continue;
      const segs = segsOf(w);
      // 折线导线：相邻顶点两两相连（用 vertices，不是 segments 方法）
      const vs = w.vertices || [];
      for (let i = 0; i + 1 < vs.length; i++) {
        const v1 = vs[i], v2 = vs[i + 1];
        if (v1.comp !== undefined && v2.comp !== undefined) {
          this.union(this.key(v1.comp, v1.pin), this.key(v2.comp, v2.pin));
        }
      }
      // 首尾必须连通（哪怕中间顶点都没有 comp）
      if (w.a && w.b && w.a.comp !== undefined && w.b.comp !== undefined) {
        this.union(this.key(w.a.comp, w.a.pin), this.key(w.b.comp, w.b.pin));
      }
    }
    /*
     * 接线端子按网络名相连：两个端子若 props.text 相同（如都是 P0.6），
     * 即使没有导线直接相连，也视为同一网络 —— 这是"网络标号"的语义。
     * 未在 build 的这部分处理前，端子只是画了个圆点的孤立引脚。
     */
    const byName = new Map();
    for (const c of components) {
      if (c.type !== 'terminal') continue;
      const nm = String(c.props?.text || '').trim();
      if (!nm) continue;                       // 空名不参与合并
      if (!byName.has(nm)) byName.set(nm, []);
      byName.get(nm).push(c);
    }
    for (const [, group] of byName) {
      for (let i = 1; i < group.length; i++) {
        this.union(this.key(group[0].id, 0), this.key(group[i].id, 0));
      }
    }

    /*
     * 端子显式绑定到某个器件引脚：端子就是该引脚的引出点，不必再画一根导线。
     * 目标器件被删除时绑定自动失效（名字仍保留为文字标注），不影响原网络。
     */
    for (const c of components) {
      if (c.type !== 'terminal') continue;
      const b = c.props?.bind;
      if (!b || !b.comp || !Number.isInteger(b.pin) || b.comp === c.id) continue;
      const target = components.find(x => x.id === b.comp);
      if (!target || !DEVICE_DEFS[target.type]?.pins?.[b.pin]) continue;
      this.union(this.key(c.id, 0), this.key(b.comp, b.pin));
    }

    /* 接线结点：找出所有经过该点的导线，把它们各自的"代表引脚"并到一起。
     * 一条导线可能只经过结点而端点在别处，因此取每条导线在该点附近的实际端点做 union。 */
    if (junctions.length) {
      const onSeg = (s, x, y) => {
        const eps = 0.5;
        return (s.y1 === s.y2 && Math.abs(y - s.y1) <= eps && x >= Math.min(s.x1, s.x2) - eps && x <= Math.max(s.x1, s.x2) + eps)
          || (s.x1 === s.x2 && Math.abs(x - s.x1) <= eps && y >= Math.min(s.y1, s.y2) - eps && y <= Math.max(s.y1, s.y2) + eps);
      };
      for (const j of junctions) {
        const hits = [];
        for (const w of wires) {
          if (!w.a || !w.b) continue;
          if (segsOf(w).some(sg => onSeg(sg, j.x, j.y))) hits.push(w);
        }
        // 至少两条导线（或一条导线跨过结点）才需要合并；合并取每条线的首端点
        for (let i = 1; i < hits.length; i++) {
          this.union(this.key(hits[0].a.comp, hits[0].a.pin), this.key(hits[i].a.comp, hits[i].a.pin));
        }
        // 若结点恰好落在某引脚上，也要把该引脚并入
        if (hits.length) {
          for (const c of components) {
            const def = DEVICE_DEFS[c.type]; if (!def) continue;
            for (let i = 0; i < def.pins.length; i++) {
              const pd = def.pins[i];
              // 引脚绝对格点 = 元件位置 + 引脚偏移（与 schematic.js 的 Part.pinGrid 一致）
              const gx = (c.x || 0) + (pd.dx || 0), gy = (c.y || 0) + (pd.dy || 0);
              if (Math.abs(gx - j.x) <= 0.5 && Math.abs(gy - j.y) <= 0.5) {
                this.union(this.key(hits[0].a.comp, hits[0].a.pin), this.key(c.id, i));
              }
            }
          }
        }
      }
    }
    // 聚合
    const groups = new Map();
    for (const c of components) {
      const def = DEVICE_DEFS[c.type]; if (!def) continue;
      for (let i = 0; i < def.pins.length; i++) {
        const r = this.find(this.key(c.id, i));
        if (!groups.has(r)) groups.set(r, []);
        groups.get(r).push({ comp: c.id, pin: i, name: def.pins[i].name, kind: def.pins[i].kind });
      }
    }
    const nets = [];
    const pinNet = new Map();
    for (const [, members] of groups) {
      const idx = nets.length;
      const net = { index: idx, members, hasGnd: members.some(m => m.kind === 'gnd'), hasVcc: members.some(m => m.kind === 'pwr'), low: false, high: false };
      nets.push(net);
      for (const m of members) pinNet.set(this.key(m.comp, m.pin), idx);
    }
    this.nets = nets; this.pinNet = pinNet;
    return { nets, pinNet };
  }
  /** 与给定元件引脚相连的所有 (元件,引脚) */
  peers(pinNet, nets, compId, pinIdx) {
    const n = pinNet.get(this.key(compId, pinIdx));
    if (n === undefined) return [];
    return nets[n].members.map(m => ({ comp: m.comp, pin: m.pin, name: m.name }));
  }
  netOf(pinNet, compId, pinIdx) { return pinNet.get(this.key(compId, pinIdx)); }
}

// ---------------------------------------------------------------- 器件模型
const SEG_FONT = {
  '0': 0x3F, '1': 0x06, '2': 0x5B, '3': 0x4F, '4': 0x66, '5': 0x6D, '6': 0x7D, '7': 0x07,
  '8': 0x7F, '9': 0x6F, 'A': 0x77, 'b': 0x7C, 'C': 0x39, 'd': 0x5E, 'E': 0x79, 'F': 0x71,
  '-': 0x40, ' ': 0x00, '.': 0x80, '_': 0x08, 'r': 0x50, 'o': 0x5C, 'n': 0x54, 'y': 0x6E,
  'u': 0x1C, 'H': 0x76, 'L': 0x38, 'P': 0x73, 't': 0x78, 'F': 0x71, 'i': 0x10, 'S': 0x6D, 'g': 0x6F, 'h': 0x74, 'p': 0x73
};
export { SEG_FONT };

/** HD44780 字符点阵：占位实现——用 5x8 简化字模渲染 ASCII 可打印字符 */
function lcdGlyph(ch) { return LCD_FONT[ch] || LCD_FONT['?']; }
const LCD_FONT = (() => {
  // 5×8 字体（每行低 5 位），覆盖 ASCII 0x20..0x7E 的常用可读子集
  const F = {};
  const def = {
    ' ': [0, 0, 0, 0, 0, 0, 0, 0],
    '!': [0x04, 0x04, 0x04, 0x04, 0x00, 0x00, 0x04, 0],
    '"': [0x0A, 0x0A, 0, 0, 0, 0, 0, 0],
    '#': [0x0A, 0x1F, 0x0A, 0x1F, 0x0A, 0, 0, 0],
    '$': [0x04, 0x0F, 0x14, 0x0E, 0x05, 0x1E, 0x04, 0],
    '%': [0x18, 0x19, 0x02, 0x04, 0x08, 0x13, 0x03, 0],
    '&': [0x0C, 0x12, 0x14, 0x08, 0x15, 0x12, 0x0D, 0],
    "'": [0x04, 0x04, 0, 0, 0, 0, 0, 0],
    '(': [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02, 0],
    ')': [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08, 0],
    '*': [0x00, 0x0A, 0x04, 0x1F, 0x04, 0x0A, 0, 0],
    '+': [0x00, 0x04, 0x04, 0x1F, 0x04, 0x04, 0, 0],
    ',': [0, 0, 0, 0, 0, 0x04, 0x04, 0x08],
    '-': [0, 0, 0, 0x1F, 0, 0, 0, 0],
    '.': [0, 0, 0, 0, 0, 0x0C, 0x0C, 0],
    '/': [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10, 0],
    '0': [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E, 0],
    '1': [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E, 0],
    '2': [0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F, 0],
    '3': [0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E, 0],
    '4': [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02, 0],
    '5': [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E, 0],
    '6': [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E, 0],
    '7': [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08, 0],
    '8': [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E, 0],
    '9': [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C, 0],
    ':': [0, 0x0C, 0x0C, 0, 0, 0x0C, 0x0C, 0],
    ';': [0, 0x0C, 0x0C, 0, 0, 0x0C, 0x04, 0x08],
    '<': [0x02, 0x04, 0x08, 0x10, 0x08, 0x04, 0x02, 0],
    '=': [0, 0, 0x1F, 0, 0x1F, 0, 0, 0],
    '>': [0x08, 0x04, 0x02, 0x01, 0x02, 0x04, 0x08, 0],
    '?': [0x0E, 0x11, 0x01, 0x02, 0x04, 0x00, 0x04, 0],
    '@': [0x0E, 0x11, 0x17, 0x15, 0x17, 0x10, 0x0E, 0],
    'A': [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11, 0],
    'B': [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E, 0],
    'C': [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E, 0],
    'D': [0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C, 0],
    'E': [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F, 0],
    'F': [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10, 0],
    'G': [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F, 0],
    'H': [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11, 0],
    'I': [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E, 0],
    'J': [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0C, 0],
    'K': [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11, 0],
    'L': [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F, 0],
    'M': [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11, 0],
    'N': [0x11, 0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0],
    'O': [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E, 0],
    'P': [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10, 0],
    'Q': [0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D, 0],
    'R': [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11, 0],
    'S': [0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E, 0],
    'T': [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0],
    'U': [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E, 0],
    'V': [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04, 0],
    'W': [0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11, 0],
    'X': [0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11, 0],
    'Y': [0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04, 0],
    'Z': [0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F, 0],
    '[': [0x0E, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0E, 0],
    '\\': [0x10, 0x08, 0x08, 0x04, 0x02, 0x02, 0x01, 0],
    ']': [0x0E, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0E, 0],
    '^': [0x04, 0x0A, 0x11, 0, 0, 0, 0, 0],
    '_': [0, 0, 0, 0, 0, 0, 0, 0x1F],
    '`': [0x08, 0x04, 0, 0, 0, 0, 0, 0],
    '{': [0x02, 0x04, 0x04, 0x08, 0x04, 0x04, 0x02, 0],
    '|': [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0],
    '}': [0x08, 0x04, 0x04, 0x02, 0x04, 0x04, 0x08, 0],
    '~': [0x00, 0x00, 0x08, 0x15, 0x02, 0, 0, 0]
  };
  for (let i = 0x21; i < 0x7F; i++) {
    const ch = String.fromCharCode(i);
    F[ch] = def[ch] || [0x1F, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1F, 0];
  }
  F[' '] = def[' '];
  F['?'] = def['?'];
  return F;
})();
export { LCD_FONT, lcdGlyph };

/* ---------------------------------------------------------------- 时间片调度器
 * 仿真时间以"机器周期"为基准（与 CPU 一致），器件按固定周期刷新。
 * 默认每 20µs（≈18.4 个机器周期）刷新一次器件，可覆盖 1kHz 数码管扫描。
 */
export class CircuitSim {
  constructor(netlist = new Netlist()) {
    this.netlist = netlist;
    this.components = [];
    this.wires = [];
    /*
     * 接线结点必须随电路一起接入仿真网表（N+98 修复）。
     * 旧版 setCircuit/rebuild 从不把 sch.junctions 传进 netlist.build，
     * 仿真里永远看不见结点：靠结点连接的支路（connectPinToPoint 接导线中段）
     * 在原理图网表里是连通的、在仿真里却是断的；拖动导线导致结点脱离后，
     * 仿真结果也"有时不变"——因为它压根没用过结点。
     */
    this.junctions = [];
    this.cpu = null;
    this.mcuComp = null;
    this.time = 0;                  // 累计机器周期
    this.dirty = true;
    this.refreshCycles = 18;        // ≈20µs @11.0592MHz
    this._acc = 0;
    this.devices = new Map();       // compId -> 器件运行时状态
    this.events = [];               // 器件级事件（供报告/诊断）
    this.listeners = { deviceChange: [] };
  }

  on(ev, fn) { if (this.listeners[ev]) this.listeners[ev].push(fn); }
  emit(ev, ...a) { for (const f of this.listeners[ev] || []) f(...a); }

  setCircuit(components, wires, junctions = []) {
    this.components = components;
    this.wires = wires;
    this.junctions = junctions || [];
    this.rebuild();
  }
  rebuild() {
    this.netlist.build(this.components, this.wires, this.junctions || []);
    this.mcuComp = this.components.find(c => DEVICE_DEFS[c.type]?.isMcu) || null;
    /*
     * 时钟频率跟着"摆在图上的那颗芯片"走。
     * 以前 CPU 固定 11.0592MHz，画 IAP12C5A62S2（22.1184MHz 晶振）时
     * 定时器/波特率/延时都对不上，学生算出来的初值和现象差一倍。
     */
    const fosc = this.mcuComp?.props?.fosc;
    if (this.cpu && fosc && this.cpu.fosc !== fosc) {
      this.cpu.fosc = fosc;
      this.cpu.mcuClockHz = fosc / this.cpu.clockPerCycle;
    }
    this.devices.clear();
    for (const c of this.components) this.devices.set(c.id, this.initDevice(c));
    this.dirty = true;
    /*
     * 边沿敏感器件（LCD1602 的 E 选通、74HC595 的移位/锁存时钟）不能靠
     * 每 18 个机器周期一次的轮询来采样：E 脉冲往往只有 1~2 个机器周期宽，
     * 轮询必然漏掉。这里挂到 CPU 的引脚跳变回调上，做到"一变就响应"。
     */
    this.pinWatch = this._buildPinWatch();
    if (this.cpu) this.cpu.onPinChange = (pinId, val) => this.handlePinChange(pinId, val);
  }

  /** pinId → [{comp, kind}]，只在 rebuild 时构建一次 */
  _buildPinWatch() {
    const map = new Map();
    const add = (pinId, entry) => {
      if (pinId === null) return;
      if (!map.has(pinId)) map.set(pinId, []);
      map.get(pinId).push(entry);
    };
    for (const c of this.components) {
      const sim = DEVICE_DEFS[c.type]?.sim;
      if (sim !== 'lcd1602' && sim !== 'hc595') continue;
      const def = DEVICE_DEFS[c.type];
      for (let i = 0; i < def.pins.length; i++) {
        const ni = this.netlist.netOf(this.netlist.pinNet, c.id, i);
        if (ni === undefined) continue;
        const net = this.netlist.nets[ni];
        if (!net) continue;
        for (const m of net.members) {
          const pid = this.pinIdOf(m.comp, m.pin);
          if (pid !== null) add(pid, { comp: c.id, kind: sim });
        }
      }
    }
    return map;
  }

  handlePinChange(pinId, val) {
    const list = this.pinWatch && this.pinWatch.get(pinId);
    if (!list) return;
    for (const e of list) {
      const c = this.components.find(x => x.id === e.comp);
      if (!c) continue;
      const st = this.devices.get(c.id);
      if (!st) continue;
      // 上升沿与下降沿都要通知：LCD 的 tick() 需要看到 E 的完整脉冲才能
      // 正确维护 lastE 状态，否则第二次选通不会被识别。
      if (e.kind === 'lcd1602') this.simLcd(c, st);
      else if (e.kind === 'hc595') this.simHc595(c, st);
    }
  }

  initDevice(c) {
    const def = DEVICE_DEFS[c.type];
    const st = { id: c.id, type: c.type, def };
    switch (def?.sim) {
      case 'led': st.on = 0; st.brightness = 0; st.current = 0; break;
      case 'seg7': st.segments = 0; st.enabled = false; st.type = c.props?.type || 'cc'; break;
      case 'seg7x4': st.segments = [0, 0, 0, 0]; st.active = [0, 0, 0, 0]; st.lastOn = [undefined, undefined, undefined, undefined]; st.type = c.props?.type || 'cc'; break;
      case 'buzzer': st.on = 0; st.freq = 0; st.volume = 0; st.toggleTimes = []; st.type = c.props?.type || 'active'; break;
      case 'key': st.pressed = false; break;
      case 'keypad': st.pressed = -1; break;
      case 'dipswitch': st.value = c.props?.value ?? 0; break;
      case 'lcd1602': st.ctrl = new HD44780(c.props?.cols || 16, c.props?.rows || 2); break;
      case 'i2cdev': st.i2c = new I2CDevice(def.label); break;
      case 'hc595': st.sr = 0; st.out = 0; st.lastShcp = 0; st.lastStcp = 0; st.lastMr = 1; break;
      /*
       * 点阵：on[] 是"人眼看到的"64 个点（含视觉暂留），now 是"这一瞬间"真正被点亮的点。
       * 两者分开，是因为 8×8 点阵必须逐行扫描：任一时刻只有一行通电，
       * 但人眼看到的是整幅图 —— 教学上正好用来说明"扫描 + 视觉暂留"。
       */
      case 'matrix': st.on = new Uint8Array(64); st.lastOn = new Float64Array(64).fill(-1e9); st.now = 0; st.scanGap = 0; break;
      case 'probe': st.history = []; st.value = 0; break;
      case 'dac0832': st.code = 0; st.vout = 0; break;
      case 'opamp': st.vout = 0; st.sat = false; break;
      case 'zener': st.v = 0; st.clamp = 0; break;
      case 'oscillo': st.head = 0; st.buf = null; break;
      case 'adc0808': st.addr = 0; st.result = 0; st.converting = false; st.convEndAt = 0; st.eoc = 1; st.lastStart = 1; break;
      case 'scopech': st.v = 0; st.buf = new Float32Array(8192); st.head = 0; st.total = 0; break;
      case 'uartterm': st.rx = []; st.txBytes = []; break;
      case 'npn': st.on = 0; break;
      default: break;
    }
    return st;
  }

  /* -------------------------------------------------- 电平读取 */
  /**
   * 网络的逻辑电平（0/1）
   * 优先级：接地 > CPU 引脚驱动 > 接电源 > 器件拉低 > 经无源器件传递 > 悬空(1)
   *
   * 为什么需要"经无源器件传递"：
   *   真实电路里 P1.0 ——1kΩ—— 三极管基极 是常见接法。若只看直连，
   *   基极网络既没有 CPU 引脚也没有电源/地，会被判为悬空高电平，
   *   导致三极管恒导通、蜂鸣器不响。这里沿电阻/电感/排阻做深度受限的
   *   电平穿透（depth ≤ 4），既能处理限流电阻，也不会在大网络里失控。
   */
  netLevel(netIndex, depth = 0, seen = null) {
    const net = this.netlist.nets[netIndex];
    if (!net) return 1;
    if (net.hasGnd) return 0;

    const cpu = this.cpu;
    if (cpu) {
      for (const m of net.members) {
        const pinId = this.pinIdOf(m.comp, m.pin);
        if (pinId !== null) {
          if (net.low) return 0;      // 外部器件把该引脚拉低（准双向口可被拉低）
          if (net.high) return 1;
          return cpu.readPin(pinId);
        }
      }
    }
    if (net.low) return 0;
    if (net.high) return 1;
    /*
     * 器件输出驱动。
     *
     * 这是"595 驱动 LED 完全没反应"的根因：74HC595 的 Q0..Q7 是推挽输出，
     * 但旧版 netLevel 只认 CPU 引脚、按键拉低和电源，接在 Q 上的网络
     * （Q + 电阻 + LED）里既没有 CPU 引脚也没有电源，于是永远落到最后那行
     * "悬空 → 视为高"，不管移位寄存器里移进了什么，LED 都不动。
     *
     * 放在 CPU 判断之后：同一条网络上如果既有 CPU 引脚又有 595 输出（少见），
     * 以 CPU 为准。OE 使能无效时返回 null（高阻），让网络按"没有人驱动"处理。
     */
    for (const m of net.members) {
      const c = this.components.find(x => x.id === m.comp);
      if (!c) continue;
      const drv = this.deviceDrive(c, m.pin);
      if (drv !== null && drv !== undefined) return drv;
    }
    if (depth >= 4) return 1;

    // 通过无源器件（电阻 / 电感 / 排阻）把电平传到本网络
    if (!seen) seen = new Set([netIndex]);
    let sawHigh = false;
    for (const m of net.members) {
      const c = this.components.find(x => x.id === m.comp);
      if (!c) continue;
      /*
       * 注意要把 resistor_s（1 格高的紧凑电阻）也算进来：
       * 74HC595 预设就是"Q → 470Ω → LED 阴极"，漏掉它的话阴极网络永远
       * 读成"悬空高"，LED 一颗都不亮（这个漏项真实存在过）。
       */
      if (!/^(resistor|resistor_s|resistor_net|inductor)$/.test(c.type)) continue;
      for (const peer of this._passivePeers(c, m.pin)) {
        const ni = this.netlist.netOf(this.netlist.pinNet, c.id, peer);
        if (ni === undefined || seen.has(ni)) continue;
        seen.add(ni);
        const lv = this.netLevel(ni, depth + 1, seen);
        seen.delete(ni);
        if (lv === 0) return 0;        // 任一支路被拉低即低（开集/上拉结构）
        sawHigh = true;
      }
    }
    if (sawHigh) return 1;
    return 1;   // 悬空：按 51 内部弱上拉视为高
  }

  /** 无源器件的"另一端"引脚列表（排阻的 COM 与每个 Rn 配对） */
  _passivePeers(c, pinIdx) {
    const def = DEVICE_DEFS[c.type];
    const n = def?.pins?.length || 0;
    if (c.type === 'resistor_net') {
      if (pinIdx === 0) { const a = []; for (let i = 1; i < n; i++) a.push(i); return a; }
      return [0];
    }
    if (n === 2) return [1 - pinIdx];
    return [];
  }

  pinIndexOf(compId, pin) { return pin; }

  /**
   * 某个器件引脚"主动驱动"的电平（0/1），不驱动则返回 null。
   *
   * 目前只有 74HC595 需要：它的 Q0..Q7 是推挽输出，能把网络拉高或拉低，
   * 是这条网络唯一的电平来源。其余器件（LED、数码管、按键、三极管）
   * 都是"负载"或"被读的一方"，不在这里处理。
   */
  deviceDrive(c, pinIdx) {
    const def = DEVICE_DEFS[c.type];
    if (!def) return null;
    const st = this.devices.get(c.id);
    if (def.sim === 'adc0808' && st) {
      // EOC 由器件直接驱动（转换中 0、结束 1）；D0~D7 三态输出，OE 低时高阻
      const name = def.pins[pinIdx]?.name || '';
      if (name === 'EOC') return st.eoc ? 1 : 0;
      const m = /^D([0-7])$/.exec(name);
      if (m) return st.enabled ? ((st.result >> Number(m[1])) & 1) : null;
      return null;
    }
    if (def.sim !== 'hc595') return null;
    if (!st) return null;
    const name = def.pins[pinIdx]?.name || '';
    const m = /^Q([0-7])$/.exec(name);
    if (m) {
      // /OE 为高时输出高阻：不驱动，交给网络自己决定（下拉/悬空）
      if (!st.enabled) return null;
      return (st.out >> Number(m[1])) & 1;
    }
    if (name === 'Q7S') return st.enabled ? ((st.out >> 7) & 1) : null;
    return null;
  }
  /** 元件引脚 → CPU 引脚编号（P0.0 → 0, P1.0 → 8 ...） */
  pinIdOf(compId, pinIdx) {
    const c = this.components.find(x => x.id === compId);
    if (!c) return null;
    const def = DEVICE_DEFS[c.type];
    if (!def?.isMcu) return null;
    const name = def.pins[pinIdx]?.name || '';
    const m = name.match(/^P([0-4])\.([0-7])$/);
    if (!m) return null;
    return ((+m[1]) << 3) | (+m[2]);
  }

  /* -------------------------------------------------- 器件刷新 */
  refresh() {
    // 每轮求解前恢复端口外部掩码（器件循环会按当前状态重新拉低；按键松开即恢复高）
    if (this.cpu && this.cpu.portExt) { for (let p = 0; p < 5; p++) this.cpu.portExt[p] = 0xFF; }
    const nets = this.netlist.nets;
    // 1) 先判定每个网络的"被拉低"状态（按键/开关/三极管等）
    for (const n of nets) { n.low = n.hasGnd; n.high = n.hasVcc; }
    for (const c of this.components) {
      const st = this.devices.get(c.id); if (!st) continue;
      const def = DEVICE_DEFS[c.type];
      switch (def?.sim) {
        case 'key': {
          /*
           * 按键 = 把 1、2 两脚短接的开关，不是"无条件把两端都拉低"。
           * 旧模型按下即 markNetLow(0)+markNetLow(1)，于是哪怕按键一端悬空
           * （原理图漏放结点/没接地），点按它照样把 MCU 引脚拉低、切换波形——物理上不成立。
           * 现在只有另一端本来就在低电平（接 GND 等）时，才把这一端拉低；
           * 两端都悬空/都高则按下无效。这样"未接通的按键"就真的按不动。
           */
          if (st.pressed) {
            const n0 = this.netlist.nets[this.netlist.netOf(this.netlist.pinNet, c.id, 0)];
            const n1 = this.netlist.nets[this.netlist.netOf(this.netlist.pinNet, c.id, 1)];
            if (n0 && n1) {
              if (n0.low && !n1.low) this.markNetLow(c, 1);
              else if (n1.low && !n0.low) this.markNetLow(c, 0);
            }
          }
          break;
        }
        case 'keypad': {
          if (st.pressed >= 0) {
            const r = Math.floor(st.pressed / 4), col = st.pressed % 4;
            this.markNetLow(c, r); this.markNetLow(c, 4 + col);
          }
          break;
        }
        case 'dipswitch': {
          for (let i = 0; i < 6; i++) if (st.value & (1 << i)) { this.markNetLow(c, i); this.markNetLow(c, 6 + i); }
          break;
        }
        case 'npn': {
          // 基极为高 → 集电极-发射极导通（集电极被拉低）
          if (this.pinLevel(c, 0) === 1) { st.on = 1; this.markNetLow(c, 1); this.markNetLow(c, 2); }
          else st.on = 0;
          break;
        }
        default: break;
      }
    }
    // 2) CPU 端口外部拉低掩码同步
    if (this.cpu && this.mcuComp) {
      const def = DEVICE_DEFS[this.mcuComp.type];
      for (let i = 0; i < def.pins.length; i++) {
        const pinId = this.pinIdOf(this.mcuComp.id, i);
        if (pinId === null) continue;
        const netIdx = this.netlist.netOf(this.netlist.pinNet, this.mcuComp.id, i);
        const net = netIdx !== undefined ? nets[netIdx] : null;
        const pulled = net ? !!net.low : false;
        this.cpu.setPinExt(pinId, pulled);
      }
      // EA 引脚必须为高，否则程序不执行（教学诊断用）
      const eaIdx = def.pins.findIndex(x => x.name === 'EA');
      if (eaIdx >= 0) {
        const n = nets[this.netlist.netOf(this.netlist.pinNet, this.mcuComp.id, eaIdx)];
        this.eaHigh = n ? (!!n.high || !n.hasGnd) : false;
      }
    }
    // 3) 各器件按网络电平更新状态
    for (const c of this.components) {
      const st = this.devices.get(c.id); if (!st) continue;
      const def = DEVICE_DEFS[c.type];
      switch (def?.sim) {
        case 'led': case 'diode': this.simLed(c, st); break;
        case 'seg7': this.simSeg7(c, st); break;
        case 'seg7x4': this.simSeg7x4(c, st); break;
        case 'buzzer': this.simBuzzer(c, st); break;
        case 'lcd1602': this.simLcd(c, st); break;
        case 'i2cdev': this.simI2c(c, st); break;
        case 'hc595': this.simHc595(c, st); break;
        case 'adc0808': this.simAdc(c, st); break;
        case 'matrix': this.simMatrix(c, st); break;
        case 'probe': this.simProbe(c, st); break;
        case 'uartterm': this.simUartTerm(c, st); break;
        default: break;
      }
    }
    // 4) 模拟量求解（DAC/运放/稳压管/探头/示波器）——降频 8:1，见 ANALOG_EVERY 注释
    this._anTick = ((this._anTick || 0) + 1) % ANALOG_EVERY;
    if (this._anTick === 0) this.simAnalogStage();
    this.emit('deviceChange');
    /*
     * 采样钩子：虚拟仪器的"器件管脚通道"要按网表电平连续采样，
     * 放在本轮刷新**之后**，拿到的是这一时刻真实的引脚电平，
     * 采样分辨率等于仿真刷新周期（≈20µs），比用定时器采准得多。
     */
    if (this.onRefresh) { try { this.onRefresh(this); } catch { /* 采样异常不能影响仿真 */ } }
  }

  /*
   * 把某个器件的引脚网络标记为低电平。
   * 除了给网表置 low（供 netLevel 计算），还要把接在该网络上的 **MCU 引脚**
   * 写进 cpu.portExt（0 = 被外部拉低）——否则 CPU 读 P1 仍是锁存器的 FF。
   * 按键、拨码开关、矩阵键盘都走这里，一处修好全部生效。
   */
  markNetLow(c, pinIdx) {
    const ni = this.netlist.netOf(this.netlist.pinNet, c.id, pinIdx);
    const n = this.netlist.nets[ni];
    if (!n) return;
    n.low = true;
    const cpu = this.cpu;
    if (cpu && cpu.portExt) {
      for (const m of n.members) {
        const pid = this.pinIdOf(m.comp && m.comp.id ? m.comp.id : m.comp, m.pin);
        if (pid !== null) cpu.portExt[(pid >> 3) & 7] &= ~(1 << (pid & 7)) & 0xFF;
      }
    }
  }
  pinLevel(c, pinIdx) {
    const n = this.netlist.netOf(this.netlist.pinNet, c.id, pinIdx);
    if (n === undefined) return 1;
    return this.netLevel(n);
  }

  simLed(c, st) {
    const a = this.pinLevel(c, 0), k = this.pinLevel(c, 1);
    const lit = a === 1 && k === 0;
    if (st.on !== (lit ? 1 : 0)) { st.on = lit ? 1 : 0; st.changedAt = this.time; this.events.push({ t: this.time, type: 'led', id: c.id, on: st.on }); }
  }
  simSeg7(c, st) {
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'dp'];
    const def = DEVICE_DEFS[c.type];
    const cc = (c.props?.type || 'cc') === 'cc';
    let seg = 0;
    for (let i = 0; i < 8; i++) {
      const lv = this.pinLevel(c, i);
      const lit = cc ? (lv === 1) : (lv === 0);
      if (lit) seg |= (1 << i);
    }
    const comIdx = def.pins.findIndex(x => x.name === 'COM');
    const com = this.pinLevel(c, comIdx);
    const enabled = cc ? (com === 0) : (com === 1);
    st.segments = enabled ? seg : 0;
    st.enabled = enabled;
  }
  simSeg7x4(c, st) {
    const cc = (c.props?.type || 'cc') === 'cc';
    let seg = 0;
    for (let i = 0; i < 8; i++) {
      const lv = this.pinLevel(c, i);
      if (cc ? lv === 1 : lv === 0) seg |= (1 << i);
    }
    // selected[] = 本刷新时刻真正被驱动的位（瞬时值，用于教学观察扫描时序）
    // active[]   = 视觉保持（动态扫描时人眼看到 4 位都"亮"，靠视觉暂留）
    if (!st.selected) st.selected = [0, 0, 0, 0];
    for (let d = 0; d < 4; d++) {
      const lv = this.pinLevel(c, 8 + d);
      const en = cc ? lv === 0 : lv === 1;
      st.selected[d] = en ? 1 : 0;
      if (en) { st.segments[d] = seg; st.active[d] = 1; st.lastOn[d] = this.time; }
      else if (st.lastOn && st.lastOn[d] !== undefined && (this.time - st.lastOn[d]) * (12 / 11059200) > 0.2) {
        st.active[d] = 0;
      }
    }
    // 记录扫描周期（相邻两次位切换的机器周期数），供"刷新率"教学计算
    const nowSel = st.selected.findIndex(v => v === 1);
    if (nowSel >= 0 && nowSel !== st._lastSel) {
      if (st._lastSel !== undefined && st._lastT !== undefined) {
        st.scanGapCycles = this.time - st._lastT;
      }
      st._lastSel = nowSel; st._lastT = this.time;
    }
  }
  /**
   * 8×8 LED 点阵（行扫描）
   *   行 R1..R8：低电平选中（阴极接地）；列 C1..C8：高电平点亮（阳极给高）。
   *
   * 显示状态怎么算才稳：
   * 一开始用"最近 0.2 秒内亮过"的时间窗，结果扫描一快就糊成相邻两行，
   * 扫描一慢又整屏全亮 —— 时间窗对 8×8 根本不能用（它本来是给 4 位数码管做的）。
   * 这里改成"锁存"模型：某一行被选中时，把当时的列数据抄进那一行的寄存器，
   * 屏幕永远显示这份寄存器内容。这正是多路扫描显示器的真实工作原理
   * （每行都有自己的驱动数据，扫描只是"轮流把数据送进去"），
   * 效果与扫描快慢无关：静态图不闪，滚动图不糊。
   *
   * st.now 额外保留"这一瞬间真正亮的点"，用来讲"任一时刻只有一行通电"。
   */
  simMatrix(c, st) {
    const def = DEVICE_DEFS[c.type];
    const idx = (n) => def.pins.findIndex(x => x.name === n);
    let rows = 0, cols = 0;
    for (let r = 0; r < 8; r++) if (this.pinLevel(c, idx('R' + (r + 1))) === 0) rows |= (1 << r);
    for (let k = 0; k < 8; k++) if (this.pinLevel(c, idx('C' + (k + 1))) === 1) cols |= (1 << k);
    st.rows = rows; st.cols = cols;

    if (rows) {
      st.lastScanAt = this.time;
      for (let r = 0; r < 8; r++) {
        if (!(rows & (1 << r))) continue;
        for (let k = 0; k < 8; k++) st.on[r * 8 + k] = (cols >> k) & 1;
      }
    } else {
      // 长时间没有任何行被选中（程序停了/没在扫描）→ 屏幕自然变暗
      const secPerCycle = 12 / (this.cpu?.fosc || 11059200);
      if (st.lastScanAt !== undefined && (this.time - st.lastScanAt) * secPerCycle > 0.5) st.on.fill(0);
    }

    st.now = 0;
    if (rows) {
      for (let r = 0; r < 8; r++) {
        if (!(rows & (1 << r))) continue;
        st.now |= (cols << (r * 8)) >>> 0;
      }
    }
    // 扫描间隔：相邻两次"换行"之间隔了多少机器周期（一帧 ≈ 8 × 该值），供算刷新率
    if (rows && st._lastRows && rows !== st._lastRows) { st.scanGap = this.time - st._lastT; st._lastT = this.time; }
    if (rows) st._lastRows = rows;
  }
  simBuzzer(c, st) {
    const a = this.pinLevel(c, 0), b = this.pinLevel(c, 1);
    if (st.type === 'active') {
      // 有源蜂鸣器：两端有电压差即发声
      const on = (a !== b);
      st.on = on ? 1 : 0; st.freq = on ? 2048 : 0;
    } else {
      /*
       * 无源蜂鸣器：需要外部方波驱动。
       * 不能只盯 '+' 脚（它可能直接接 VCC 而恒定不变），必须同时观察两端：
       * 任一端电平变化即记为一次半周期。
       */
      const sig = (a << 1) | b;
      if (st.lastSig === undefined) st.lastSig = sig;
      if (sig !== st.lastSig) {
        st.lastSig = sig;
        st.toggleTimes.push(this.time);
        if (st.toggleTimes.length > 64) st.toggleTimes.shift();
      }
      const n = st.toggleTimes.length;
      if (n >= 4) {
        const span = st.toggleTimes[n - 1] - st.toggleTimes[0];
        const half = span / (n - 1);                    // 每个半周期多少机器周期
        const secPerCycle = half * 2 * (12 / 11059200);
        st.freq = secPerCycle > 0 ? Math.round(1 / secPerCycle) : 0;
      } else st.freq = 0;
      const last = n ? st.toggleTimes[n - 1] : -1e9;
      st.on = (this.time - last) < 400 ? 1 : 0;         // 400 周期内仍在振动
    }
    st.effective = st.on && (st.type === 'active' || st.freq > 20);
  }
  simLcd(c, st) {
    const ctrl = st.ctrl;
    /*
     * 一律按**引脚名**找下标，不能写死 3/4/5/6..13。
     * 写死序号是上一版留下的坑：那时器件脚按实物 1..16 顺序排，序号刚好对得上；
     * 一旦重排引脚（把信号和电源分开站队），RS/RW/E 就指到 D3/D4/D5 上，
     * 仿真读到的是错位数据 —— 而且不报错，只是屏幕上出乱码。
     */
    const def = DEVICE_DEFS[c.type];
    const idx = (n) => def.pins.findIndex(x => x.name === n);
    const iRs = idx('RS'), iRw = idx('RW'), iE = idx('E');
    const rs = iRs < 0 ? 0 : this.pinLevel(c, iRs);
    const rw = iRw < 0 ? 0 : this.pinLevel(c, iRw);
    const e = iE < 0 ? 0 : this.pinLevel(c, iE);
    let data = 0;
    for (let i = 0; i < 8; i++) {
      const j = idx('D' + i);
      if (j >= 0 && this.pinLevel(c, j) === 1) data |= (1 << i);
    }
    /*
     * HD44780 读状态寄存器：RS=0、RW=1 时 BF 输出到 D7（0=不忙，1=忙）。
     * 教材标准程序 `while(dt & 0x80)` 等 BF=0 才写。Proteus 输出 BF；平台此前
     * 不输出，P0 悬空读成 0xFF（D7=1）→ 死循环卡死。
     * 这里在读状态期间把 D7 所连 CPU 引脚经 setPinExt 拉低（BF=0），写状态恢复。
     * portExt 只参与"读引脚"的 pinValue、不参与写端口(portLatch)，所以及时恢复
     * 后不会污染随后写入的命令/数据（旧 markNetLow 方案正是缺了恢复才把 0x85 削成 0x05）。
     */
    const iD7 = idx('D7');
    if (iD7 >= 0 && this.cpu) {
      const ni = this.netlist.netOf(this.netlist.pinNet, c.id, iD7);
      const net = ni === undefined ? null : this.netlist.nets[ni];
      let d7Pin = null;
      if (net) for (const m of net.members) {
        const pid = this.pinIdOf(m.comp, m.pin);
        if (pid !== null) { d7Pin = pid; break; }
      }
      if (d7Pin !== null) {
        if (rs === 0 && rw === 1) this.cpu.setPinExt(d7Pin, true);   // BF=0：拉低 D7
        else this.cpu.setPinExt(d7Pin, false);                       // 写状态：恢复，不污染数据
      }
    }
    ctrl.tick(rs, rw, e, data);
  }
  simI2c(c, st) {
    // 需要 SCL/SDA 引脚名定位
    const def = DEVICE_DEFS[c.type];
    const sclIdx = def.pins.findIndex(x => x.name === 'SCL');
    const sdaIdx = def.pins.findIndex(x => x.name === 'SDA');
    if (sclIdx < 0 || sdaIdx < 0) return;
    const scl = this.pinLevel(c, sclIdx), sda = this.pinLevel(c, sdaIdx);
    const res = st.i2c.clock(scl, sda, c.props?.addr ?? 0xA0);
    if (res && res.pullLow) {
      const n = this.netlist.nets[this.netlist.netOf(this.netlist.pinNet, c.id, sdaIdx)];
      if (n) n.low = true;
    }
  }
  simHc595(c, st) {
    const def = DEVICE_DEFS[c.type];
    const idx = (n) => def.pins.findIndex(x => x.name === n);
    const mr = this.pinLevel(c, idx('MR'));
    if (mr === 0) { st.sr = 0; }
    const shcp = this.pinLevel(c, idx('SHCP'));
    const ds = this.pinLevel(c, idx('DS'));
    if (st.lastShcp === 0 && shcp === 1) {
      st.sr = ((st.sr << 1) | ds) & 0xFF;
      st.events = st.events || [];
    }
    st.lastShcp = shcp;
    const stcp = this.pinLevel(c, idx('STCP'));
    if (st.lastStcp === 0 && stcp === 1) { st.out = st.sr; st.latchAt = this.time; }
    st.lastStcp = stcp;
    const oe = this.pinLevel(c, idx('OE'));
    st.enabled = (oe === 0);
    st.bits = st.out;
  }
  /* -------------------------------------------------- 模拟量求解 */
  /**
   * 模拟节点电压表：netIndex → 伏特（与数字电平分开存储）。
   * 与数字网表共用同一套导线网络，因此"同一节点"既能是数字高/低，
   * 也能带一个连续的模拟电压读数——示波器探头读的就是这个值。
   */
  analogNetOf(c, pinIdx) {
    return this.netlist.netOf(this.netlist.pinNet, c.id, pinIdx);
  }
  analogGet(c, pinIdx) {
    const ni = this.analogNetOf(c, pinIdx);
    if (ni === undefined) return null;
    return this.analogNets.get(ni) ?? null;
  }
  analogSet(c, pinIdx, v) {
    const ni = this.analogNetOf(c, pinIdx);
    if (ni !== undefined) this.analogNets.set(ni, v);
  }
  pinIndex(c, name) {
    const def = DEVICE_DEFS[c.type];
    return def ? def.pins.findIndex(x => x.name === name) : -1;
  }

  /**
   * 模拟阶段：每轮器件刷新后执行一次。
   * 传播顺序 = 信号流：源(DAC) → 放大(运放，跑两遍以支持级联) → 钳位(稳压管) → 采样(探头)。
   * 教学电路的模拟链很短（3~5 级），前向一遍求解已足够精确，
   * 也避免通用节点法在小规模网络上反复调收敛的复杂度。
   */
  simAnalogStage() {
    if (!this.analogNets) this.analogNets = new Map();
    this.analogNets.clear();
    const simOf = (c) => DEVICE_DEFS[c.type]?.sim;
    for (const c of this.components) if (simOf(c) === 'dac0832') this.simDac(c, this.devices.get(c.id));
    for (let pass = 0; pass < 2; pass++)
      for (const c of this.components) if (simOf(c) === 'opamp') this.simOpamp(c, this.devices.get(c.id));
    // 示波器器件采样必须放在模拟阶段（analogNets 已填好）：数字阶段里 analogNets 还没建
    for (const c of this.components) if (simOf(c) === 'oscillo') this.simOscillo(c, this.devices.get(c.id));
    for (const c of this.components) if (simOf(c) === 'zener') this.simZener(c, this.devices.get(c.id));
    for (const c of this.components) if (simOf(c) === 'scopech') this.simScopeCh(c, this.devices.get(c.id));
  }

  /** DAC0832：DI0..DI7 数字电平组成 8 位码 → 输出 -(Vref×code)/256 */
  simDac(c, st) {
    if (!st) return;
    let code = 0;
    for (let i = 0; i < 8; i++) {
      const idx = this.pinIndex(c, 'DI' + i);
      if (idx >= 0 && this.pinLevel(c, idx) === 1) code |= (1 << i);
    }
    const vref = Number(c.props?.vref ?? 5);
    st.code = code;
    st.vout = -(vref * code) / 256;
    this.analogSet(c, this.pinIndex(c, 'IOUT1'), st.vout);
  }

  /** 运放：反相 inv（默认）/ 同相 noninv / 跟随 buffer，输出饱和到 ±Vsat */
  simOpamp(c, st) {
    if (!st) return;
    const vp = this.analogGet(c, this.pinIndex(c, 'IN+')) ?? 0;
    const vn = this.analogGet(c, this.pinIndex(c, 'IN-')) ?? 0;
    const mode = c.props?.mode || 'inv';
    const gain = Number(c.props?.gain ?? 1);
    const vsat = Math.abs(Number(c.props?.vsat ?? 12));
    let vo = mode === 'buffer' ? vp : (mode === 'noninv' ? gain * (vp - vn) : -gain * vn);
    if (!Number.isFinite(vo)) vo = 0;
    st.sat = Math.abs(vo) > vsat;
    st.vout = Math.max(-vsat, Math.min(vsat, vo));
    this.analogSet(c, this.pinIndex(c, 'OUT'), st.vout);
  }

  /** 稳压管：阴极所在节点按 ±vz 钳位（阳极视为接地） */
  simZener(c, st) {
    if (!st) return;
    const vz = Math.abs(Number(c.props?.vz ?? 9.1));
    const ni = this.analogNetOf(c, this.pinIndex(c, 'K'));
    if (ni === undefined) return;
    const v = this.analogNets.get(ni);
    if (v == null) { st.clamp = 0; return; }
    if (v > vz) { this.analogNets.set(ni, vz); st.clamp = 1; }
    else if (v < -vz) { this.analogNets.set(ni, -vz); st.clamp = 1; }
    else st.clamp = 0;
    st.v = this.analogNets.get(ni);
  }

  /** 示波器探头：采样节点电压进环形缓冲（约 20µs/点，8192 点 ≈ 160ms 窗口） */
  simScopeCh(c, st) {
    if (!st) return;
    const v = this.analogGet(c, 0);
    st.v = v == null ? 0 : v;
    if (!st.buf) { st.buf = new Float32Array(8192); st.head = 0; }
    st.buf[st.head] = st.v;
    st.head = (st.head + 1) % st.buf.length;
    st.total = (st.total || 0) + 1;
  }

  /** ADC0808：地址锁存选通 IN0~IN7，START 下降沿启动转换，EOC 结束标志，OE 开放三态输出 */
  simAdc(c, st) {
    if (!st) return;
    const def = DEVICE_DEFS[c.type];
    const idx = (n) => def.pins.findIndex(x => x.name === n);
    // ALE 高电平期间跟随地址，下降沿锁存——教学简化为"ALE 高即跟随"
    if (this.pinLevel(c, idx('ALE')) === 1) {
      st.addr = (this.pinLevel(c, idx('ADDC')) === 1 ? 4 : 0)
        | (this.pinLevel(c, idx('ADDB')) === 1 ? 2 : 0)
        | (this.pinLevel(c, idx('ADDA')) === 1 ? 1 : 0);
    }
    const start = this.pinLevel(c, idx('START'));
    if (st.lastStart === 1 && start === 0 && !st.converting) {
      st.converting = true;
      st.convEndAt = this.time + 128;      // 简化：约 6 个刷新周期后完成
      st.eoc = 0;                          // 转换期间 EOC 保持低
    }
    st.lastStart = start;
    if (st.converting && this.time >= st.convEndAt) {
      // 把选中通道的模拟电压量化为 8 位码（VREF+ 取 props.vref，VREF- 视为 0）
      const v = this.analogGet(c, idx('IN' + st.addr)) ?? 0;
      const vref = Math.max(0.001, Number(c.props?.vref ?? 5));
      st.result = Math.max(0, Math.min(255, Math.round((v / vref) * 255)));
      st.converting = false;
      st.eoc = 1;
    }
    st.enabled = this.pinLevel(c, idx('OE')) === 1;
  }

  /** 示波器：每模拟周期采样 4 个通道引脚的电压，环形缓冲供浮窗读取（索引只查一次） */
  simOscillo(c, st) {
    if (!st.buf) {
      st.buf = [new Float32Array(8192), new Float32Array(8192), new Float32Array(8192), new Float32Array(8192)];
      st.head = 0;
      const def = DEVICE_DEFS[c.type];
      st.idx = OSC_CH_NAMES.map(n => def.pins.findIndex(x => x.name === n));
    }
    for (let k = 0; k < 4; k++) {
      const i = st.idx[k];
      let v = 0;
      if (i >= 0) {
        const a = this.analogGet(c, i);
        if (a != null) v = a;
        else {
          const ni = this.analogNetOf(c, i);
          const net = ni != null && this.netlist ? this.netlist.nets[ni] : null;
          v = net && net.high ? 5 : 0;
        }
      }
      st.buf[k][st.head] = v;
    }
    st.head = (st.head + 1) & 8191;
  }

  simProbe(c, st) {
    const v = this.pinLevel(c, 0);
    st.value = v;
    if (st.last !== v) {
      st.history.push({ t: this.time, v });
      if (st.history.length > 20000) st.history.shift();
      st.last = v;
    }
  }
  simUartTerm(c, st) {
    const txd = this.pinLevel(c, 1);   // TXD 引脚接收来自 MCU 的发送
    if (st.lastTxd === undefined) st.lastTxd = txd;
    if (st.lastTxd === 1 && txd === 0) { st.txBytes.push({ t: this.time }); }
    st.lastTxd = txd;
  }

  /* -------------------------------------------------- 主循环 */
  /** 推进 delayCycles 个机器周期 */
  run(delayCycles) {
    if (!this.cpu) return;
    let left = delayCycles;
    while (left > 0) {
      const chunk = Math.min(left, Math.max(1, this.refreshCycles - this._acc));
      this.cpu.runCycles(chunk);
      this._acc += chunk;
      left -= chunk;
      this.time = this.cpu.cycles;
      if (this._acc >= this.refreshCycles) { this._acc = 0; this.refresh(); }
    }
  }
  /** 单步（一条指令） */
  step() {
    if (!this.cpu) return 0;
    const c = this.cpu.stepOne();
    this.time = this.cpu.cycles;
    this._acc += c;
    if (this._acc >= this.refreshCycles) { this._acc = 0; this.refresh(); }
    return c;
  }
  reset() {
    this.time = 0; this._acc = 0;
    for (const c of this.components) this.devices.set(c.id, this.initDevice(c));
    this.events = [];
    this.refresh();
  }

  /* -------------------------------------------------- 功耗/电流粗估（教学用） */
  estimateCurrent() {
    let mA = 12;      // MCU 自身
    for (const c of this.components) {
      const st = this.devices.get(c.id); const def = DEVICE_DEFS[c.type];
      if (def?.sim === 'led' && st.on) mA += 8 * (c.props?.count || 1);
      else if (def?.sim === 'seg7') mA += (st.enabled ? 6 * popcount(st.segments) : 0);
      else if (def?.sim === 'seg7x4') mA += st.active.reduce((a, b) => a + b, 0) * 6 * popcount(st.segments[0] | st.segments[1] | st.segments[2] | st.segments[3]) / 4;
      else if (def?.sim === 'buzzer' && st.effective) mA += 25;
      else if (def?.sim === 'lcd1602') mA += 1.5;
    }
    return Math.round(mA);
  }
}
function popcount(v) { let c = 0; while (v) { c += v & 1; v >>= 1; } return c; }

/* ================================================================ HD44780
 * LCD1602 控制器（教学级完整实现）
 * 支持：8/4 位总线、忙标志、DDRAM 写入、光标/移位、CGRAM、显示开关、
 *       屏幕滚动、字符发生器（内置 5×8 点阵字体）
 */
export class HD44780 {
  constructor(cols = 16, rows = 2) {
    this.cols = cols; this.rows = rows;
    this.ddram = new Uint8Array(80).fill(0x20);
    this.cgram = new Uint8Array(64);
    this.address = 0;
    this.shift = 0;
    this.displayOn = true;
    this.cursorOn = false;
    this.blinkOn = false;
    this.incMode = true;
    this.entryShift = false;
    this.busy = false;
    this.busyUntil = 0;
    this.nibble = 0;             // 4 位模式下高低半字节计数
    this.lastE = 0;
    this.functionSet = 0x38;
    this.inited = false;
    this.initStage = 0;
    this.log = [];
  }
  /** 由仿真循环按引脚电平调用；rs/rw/e 为电平，data 为 8 位总线值 */
  tick(rs, rw, e, data) {
    if (e === 1 && this.lastE === 0) this.strobe(rs, rw, data);
    this.lastE = e;
  }
  strobe(rs, rw, data) {
    if (rw === 1) return;              // 读操作不改变状态（忙标志由 busy 模拟）
    const fourBit = !(this.functionSet & 0x10);
    if (fourBit) {
      // 4 位模式：两次写组成一个字节，高半字节在前
      if (!this.halfPending) { this.nibble = data & 0xF0; this.halfPending = true; return; }
      const byte = this.nibble | ((data >> 4) & 0x0F);
      this.halfPending = false;
      this.execute(rs, byte);
      return;
    }
    // 8 位模式
    this.execute(rs, data & 0xFF);
  }
  execute(rs, byte) {
    if (rs === 0) this.command(byte); else this.writeData(byte);
  }
  command(b) {
    this.log.push({ t: 'cmd', v: b });
    if (b & 0x80) { this.address = b & 0x7F; return; }          // Set DDRAM address
    if ((b & 0xF8) === 0x40) { this.cgramAddr = b & 0x3F; this.inCgram = true; return; }  // Set CGRAM
    if (b & 0x20) {                                             // Function set
      this.functionSet = b; this.inCgram = false;
      if (!(b & 0x10)) this.halfPending = false;
      this.inited = true;
      return;
    }
    if ((b & 0xFC) === 0x04) {                                  // Entry mode
      this.incMode = !!(b & 0x02); this.entryShift = !!(b & 0x01); return;
    }
    if ((b & 0xF8) === 0x08) {                                  // Display on/off
      this.displayOn = !!(b & 0x04); this.cursorOn = !!(b & 0x02); this.blinkOn = !!(b & 0x01); return;
    }
    if ((b & 0xF0) === 0x10) {                                  // Cursor/display shift
      const dir = (b & 0x04) ? 1 : -1;
      if (b & 0x08) this.shift = (this.shift + dir + 40) % 40;
      else this.address = (this.address + dir + 80) % 80;
      return;
    }
    /*
     * 0x01 清屏 / 0x02 归位：教材程序几乎都会在初始化和循环里写 0x01。
     * 以前这里漏了 0x01（最后一条 `(b & 0xFC) === 0x20` 实际只匹配 0x20~0x23，
     * 而那一段早被 Function set 分支截走，是死代码），于是上电误采进 DDRAM[0]
     * 的 0xFF（显示为 ÿ）永远擦不掉，学生以为程序错。
     * 真实 HD44780：0x01 清 DDRAM + 地址/移位归零；0x02 只归位不清屏。
     * 忙标志/延时由程序自己的 delay 模拟，这里不模拟 busy 等待。
     */
    if (b === 0x01) {
      this.ddram.fill(0x20);
      this.address = 0;
      this.shift = 0;
      return;
    }
    if (b === 0x02) { this.address = 0; this.shift = 0; return; }
  }
  writeData(byte) {
    if (this.inCgram) {
      this.cgram[(this.cgramAddr || 0) & 0x3F] = byte & 0x1F;
      this.cgramAddr = ((this.cgramAddr || 0) + 1) & 0x3F;
      return;
    }
    this.ddram[this.address & 0x7F] = byte;
    if (this.incMode) this.address = (this.address + 1) & 0x7F;
    else this.address = (this.address - 1 + 128) & 0x7F;
  }
  /** 取某行某列要显示的字符码 */
  charAt(row, col) {
    // 常见 16×2 行地址：0x00 与 0x40
    const base = row === 0 ? 0x00 : 0x40;
    const a = (base + col + (row === 0 ? this.shift : this.shift)) & 0x7F;
    return this.ddram[a] || 0x20;
  }
  /** 当前地址所在行列（用于光标显示） */
  cursorPos() {
    const a = this.address & 0x7F;
    const row = a >= 0x40 ? 1 : 0;
    const base = row === 0 ? 0x00 : 0x40;
    return { row, col: (a - base + 40) % 40 };
  }
  getText() {
    const out = [];
    for (let r = 0; r < this.rows; r++) {
      let s = '';
      for (let c = 0; c < this.cols; c++) s += String.fromCharCode(this.charAt(r, c));
      out.push(s);
    }
    return out;
  }
}

/* ================================================================ I2C 器件
 * 通用 I2C 从机：采样 SCL/SDA 的起始/停止/位传输，实现字节级收发。
 * 支持 AT24C02 EEPROM（读写内部 256B 存储）与 SSD1306 命令接收。
 */
export class I2CDevice {
  constructor(label = '') {
    this.label = label;
    this.reset();
    this.mem = new Uint8Array(256);
    this.wordAddr = 0;
    this.mode = 'idle';
  }
  reset() {
    this.lastScl = 1; this.lastSda = 1;
    this.state = 'idle';        // idle | addr | data | ack
    this.bitCnt = 0; this.shiftReg = 0;
    this.rw = 0; this.addr = 0;
    this.pullLow = false;
    this.bytes = [];
    this.ackPending = false;
    this.dataOut = 0;
    this.phase = 0;
  }
  /** 每个仿真刷新周期调用一次 */
  clock(scl, sda, addrBase = 0xA0) {
    let pullLow = false;
    const sclRise = (this.lastScl === 0 && scl === 1);
    const sclFall = (this.lastScl === 1 && scl === 0);
    const sdaChangeWhileSclHigh = (scl === 1 && this.lastSda !== sda);
    if (scl === 1 && sdaChangeWhileSclHigh) {
      if (this.lastSda === 1 && sda === 0) { this.start(); }      // START
      else if (this.lastSda === 0 && sda === 1) { this.stop(); }  // STOP
    } else if (sclRise) {
      this.sample(sda, addrBase);
    } else if (sclFall) {
      this.shiftOut();
    }
    this.lastScl = scl; this.lastSda = sda;
    // ACK 阶段：从机拉低 SDA
    if (this.state === 'ack' && scl === 0) pullLow = true;
    this.pullLow = pullLow;
    return { pullLow, data: this.dataOut, state: this.state };
  }
  start() { this.state = 'addr'; this.bitCnt = 0; this.shiftReg = 0; this.bytes = []; }
  stop() { this.onStop(); this.state = 'idle'; this.bitCnt = 0; }
  sample(sda, addrBase) {
    if (this.state === 'ack') { this.state = 'data'; this.bitCnt = 0; this.shiftReg = 0; return; }
    this.shiftReg = ((this.shiftReg << 1) | (sda & 1)) & 0xFF;
    this.bitCnt++;
    if (this.bitCnt === 8) {
      this.bytes.push(this.shiftReg);
      if (this.state === 'addr') {
        this.addr = (this.shiftReg >> 1) & 0x7F;
        this.rw = this.shiftReg & 1;
        this.state = 'ack';
        this.onAddress();
      } else {
        this.onByte(this.shiftReg);
        this.state = 'ack';
      }
      this.bitCnt = 0; this.shiftReg = 0;
    }
  }
  shiftOut() {
    if (this.state === 'ack' || this.bitCnt < 0) return;
    // 从机在读模式下逐位输出
    if (this.rw === 1 && this.state === 'data') {
      this.dataOut = (this.readByte >> (7 - this.bitCnt)) & 1;
      this.bitCnt++;
      if (this.bitCnt === 8) this.bitCnt = 0;
    }
  }
  onAddress() {
    if (this.rw === 0) { this.phase = 'wordaddr'; }
    else { this.readByte = this.mem[this.wordAddr & 0xFF]; this.phase = 'read'; }
  }
  onByte(b) {
    if (this.label && this.label.includes('AT24')) {
      if (this.phase === 'wordaddr') { this.wordAddr = b; this.phase = 'mem'; return; }
      if (this.rw === 0) { this.mem[this.wordAddr & 0xFF] = b; this.wordAddr = (this.wordAddr + 1) & 0xFF; }
    } else {
      this.cmds = this.cmds || []; this.cmds.push(b);
      if (this.cmds.length > 512) this.cmds.shift();
    }
  }
  onStop() { this.phase = 'idle'; }
}
