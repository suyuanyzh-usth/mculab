/*-------------------------------------------------------------------------
   STC12C5A.H —— IAP12C5A62S2 / STC12C5A60S2 寄存器声明（教学用精简版）

   适用型号：STC12C5Axx / STC12LE5Axx / IAP12C5Axx / IAP12LE5Axx
             （xx = 16/32/40/52/60，封装 DIP-40 / LQFP-44 等）

   说明：
   1. 本文件面向"上升沿光立方 WiFi 版"原理图上的主控 IAP12C5A62S2。
      它与 STC89C52 同为 DIP-40、引脚一一对应，所以基础 SFR 直接复用
      stc89.h（平台已内置），只在这里补上 STC12C5A 系列新增的寄存器。
   2. 平台仿真内核按标准 12T 8051 时序运行，且只实现标准 8051 的 SFR。
      因此本文件中标注 [增强] 的寄存器在仿真里"写入被忽略"，
      但代码可以正常编译、下载到实物后功能完好。
   3. 头文件名沿用厂商写法（全大写 + .H），便于直接粘贴厂商例程。
-------------------------------------------------------------------------*/

#ifndef __STC12C5A_H__
#define __STC12C5A_H__

#include <stc89.h>

/* ---------------------------------------------------------------- 时钟与总线 */
/* 时钟分频控制  [增强]  Bit7..Bit0 = CLKS2 CLKS1 CLKS0 - - - - */
SFR(CLK_DIV, 0x97);

/* 独立波特率发生器重装值（UART 用）  [增强] */
SFR(BRT, 0x9C);

/* P1 口模拟功能控制（置 1 则该脚作 A/D 用）  [增强] */
SFR(P1ASF, 0x9D);

/* ---------------------------------------------------------------- 端口扩展 */
/* P4 口配置：P4.7..P4.4 是否作为 I/O  [增强] */
SFR(P4SW, 0xBB);

/* ---------------------------------------------------------------- A/D 转换 */
/* ADC 控制：ADC_POWER SPEED1 SPEED0 ADC_FLAG ADC_START CHS2 CHS1 CHS0  [增强] */
SFR(ADC_CONTR, 0xBC);

/* A/D 转换结果高 8 位  [增强] */
SFR(ADC_DATA, 0xBE);

/* A/D 转换结果低 2 位（放在高两位）  [增强] */
SFR(ADC_LOW2, 0xBF);

/* ---------------------------------------------------------------- 中断扩展 */
/* 中断优先级高 2 位（与 IPH 配合）  [增强] */
SFR(IP2, 0xB5);

/* ================================================================ 位定义
 * 只列出教学中常用的几位，避免与 stc89.h 重复。
 * 注意：SDCC 不认 Keil 的 "sbit x = SFR^4" 写法，必须用 SBIT 宏。
 */
SBIT(ADC_FLAG,  0xBC, 4);
SBIT(ADC_START, 0xBC, 3);


/* ---------------- Keil C51 关键字兼容垫片 ----------------
 * 目的：学生按 Keil 教材写的代码（const code 数组、xdata 变量、bit 标志位等）
 *       在 SDCC 下直接可编译，不必改程序。
 * 说明：
 *   · code/data/idata/xdata/pdata/bdata/bit 映射到 SDCC 的 __code/__data/... 存储类；
 *   · sbit / sfr 的 Keil 语法（sbit k=P1^0;）不能整体宏化，SDCC 已支持 sbit 关键字，
 *     若个别版本不支持，请改用头文件里的 P1_0 形式；
 *   · 这些名字在 Keil 里本身就是关键字，正常代码不会拿它们当变量名，映射无副作用。
 */
#ifndef MCULAB_KEIL_COMPAT_H
#define MCULAB_KEIL_COMPAT_H
#define code   __code
#define data   __data
#define idata  __idata
#define xdata  __xdata
#define pdata  __pdata
#define bdata  __bdata
#define bit    __bit
#endif

#endif /* __STC12C5A_H__ */
