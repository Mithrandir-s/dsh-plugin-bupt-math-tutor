#!/usr/bin/env node
/**
 * 独立 MCP stdio 服务。
 *
 * 插件本身在宿主进程里直接调用 lib/memory.mjs，不需要这个文件；
 * 它的作用是让**任意 MCP 客户端**（其它 dsh 会话、Claude Desktop、Cursor……）
 * 复用同一份记忆库与题库，满足"记忆可被其他对话复用"的要求。
 *
 * 用法：
 *   node server/math-memory.mjs                    # 用包内 data/
 *   node server/math-memory.mjs --data-dir D:/x    # 指定数据目录
 *   MATH_TUTOR_DATA=D:/x node server/math-memory.mjs
 *   node server/math-memory.mjs --selftest         # 自测
 */
import { serve } from '../lib/memory.mjs';

serve();
