//go:build bindings

package main

// Wails 生成绑定时只加载接口类型，跳过应用运行时初始化。
const bindingsGenerationMode = true
