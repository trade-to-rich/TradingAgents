// 手写最小 Agent 循环：ReAct + 流式 tool call 解析 + 并发超时 + 预算收束 + 错误回写。
// 只依赖标准库，go run 最小循环.go 即可看到完整轨迹。
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"
)

// ---- 契约层 ----
type ToolCall struct {
	ID   string
	Name string
	Args map[string]any
}

type Message struct {
	Role      string // system | user | assistant | tool
	Content   string
	ToolCalls []ToolCall
	CallID    string
	Name      string
}

type Chunk struct {
	Kind      string // text | call_start | args_delta
	Text      string
	ID        string
	Name      string
	ArgsDelta string
}

type Model interface {
	Stream(ctx context.Context, msgs []Message, tools []string, final bool) <-chan Chunk
}
type Tool func(ctx context.Context, args map[string]any) (string, error)

// ---- 流式解析：arguments 是分片 JSON，按 id 累积，通道关闭时统一解析 ----
type callBuffer struct {
	id, name string
	args     strings.Builder
}

type streamed struct {
	text  strings.Builder
	calls []ToolCall
}

func collect(ctx context.Context, chunks <-chan Chunk) (streamed, error) {
	var out streamed
	buffers := map[string]*callBuffer{}
	order := []string{}
	for {
		select {
		case <-ctx.Done():
			return out, ctx.Err()
		case c, ok := <-chunks:
			if !ok {
				for _, id := range order {
					b := buffers[id]
					args := map[string]any{}
					if s := strings.TrimSpace(b.args.String()); s != "" {
						if err := json.Unmarshal([]byte(s), &args); err != nil {
							return out, fmt.Errorf("tool %s bad args: %w", b.name, err)
						}
					}
					out.calls = append(out.calls, ToolCall{ID: b.id, Name: b.name, Args: args})
				}
				return out, nil
			}
			switch c.Kind {
			case "text":
				out.text.WriteString(c.Text)
			case "call_start":
				buffers[c.ID] = &callBuffer{id: c.ID, name: c.Name}
				order = append(order, c.ID)
			case "args_delta":
				if b := buffers[c.ID]; b != nil {
					b.args.WriteString(c.ArgsDelta)
				}
			}
		}
	}
}

// ---- 并发执行：各写自己下标不加锁；错误转成文本回写，永不抛出 ----
func runTools(ctx context.Context, calls []ToolCall, tools map[string]Tool) []Message {
	out := make([]Message, len(calls))
	var wg sync.WaitGroup
	for i, call := range calls {
		wg.Add(1)
		go func(i int, call ToolCall) {
			defer wg.Done()
			tool, ok := tools[call.Name]
			if !ok {
				out[i] = Message{Role: "tool", CallID: call.ID, Name: call.Name,
					Content: "no tool named " + call.Name}
				return
			}
			answer, err := tool(ctx, call.Args)
			if err != nil {
				out[i] = Message{Role: "tool", CallID: call.ID, Name: call.Name,
					Content: "tool failed: " + err.Error()}
				return
			}
			out[i] = Message{Role: "tool", CallID: call.ID, Name: call.Name, Content: answer}
		}(i, call)
	}
	wg.Wait()
	return out
}

// ---- ReAct 主循环 ----
func loop(ctx context.Context, model Model, tools map[string]Tool, question string, maxSteps int) (string, error) {
	names := make([]string, 0, len(tools))
	for n := range tools {
		names = append(names, n)
	}
	msgs := []Message{{Role: "user", Content: question}}
	for step := 1; step <= maxSteps; step++ {
		final := step == maxSteps // 触顶强制收束：不再给工具
		got, err := collect(ctx, model.Stream(ctx, msgs, names, final))
		if err != nil {
			return "", err
		}
		if len(got.calls) == 0 || final {
			return got.text.String(), nil
		}
		msgs = append(msgs, Message{Role: "assistant", Content: got.text.String(), ToolCalls: got.calls})
		callCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		results := runTools(callCtx, got.calls, tools)
		cancel()
		msgs = append(msgs, results...)
	}
	return "", fmt.Errorf("budget exhausted")
}

// ---- 脚本模型，只为跑通链路 ----
type scriptModel struct{ step int }

func (m *scriptModel) Stream(ctx context.Context, _ []Message, _ []string, final bool) <-chan Chunk {
	ch := make(chan Chunk, 16)
	go func() {
		defer close(ch)
		m.step++
		if m.step == 1 && !final {
			ch <- Chunk{Kind: "text", Text: "先查历史价格与报价。\n"}
			ch <- Chunk{Kind: "call_start", ID: "c1", Name: "price_history"}
			for _, d := range []string{`{"symbol":"QQQ"`, `,"period":"1y"}`} {
				ch <- Chunk{Kind: "args_delta", ID: "c1", ArgsDelta: d}
			}
			ch <- Chunk{Kind: "call_start", ID: "c2", Name: "quote"}
			ch <- Chunk{Kind: "args_delta", ID: "c2", ArgsDelta: `{"symbol":"QQQ"}`}
			return
		}
		ch <- Chunk{Kind: "text", Text: "结论：QQQ 近一年最大回撤 12%，当前 620.10（[e1][e2]）"}
	}()
	return ch
}

func main() {
	tools := map[string]Tool{
		"price_history": func(_ context.Context, a map[string]any) (string, error) {
			return fmt.Sprintf("[e1] %v 近一年日线，最大回撤 12%%", a["symbol"]), nil
		},
		"quote": func(_ context.Context, a map[string]any) (string, error) {
			return fmt.Sprintf("[e2] %v 最新价 620.10", a["symbol"]), nil
		},
	}
	answer, err := loop(context.Background(), &scriptModel{}, tools, "QQQ 现在什么情况？", 8)
	if err != nil {
		panic(err)
	}
	fmt.Println("=== 最终答案 ===")
	fmt.Println(answer)
}
