/* AT89X52.H — Keil 兼容垫片（大小写不敏感文件系统不保证，故单独提供） */
#ifndef MCULAB_AT89X52_H
#define MCULAB_AT89X52_H
#include <8052.h>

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

#endif
