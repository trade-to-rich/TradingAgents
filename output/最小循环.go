package main

import "fmt"

type Msg struct{ Role, Content string }
type Call struct {
	Name string
	Args map[string]any
}
type LLM func(msgs []Msg, final bool) (string, []Call)
type Tool func(map[string]any) (string, error)

func loop(ask LLM, tools map[string]Tool, q string, max int) string {
	msgs := []Msg{{"user", q}}
	for i := 1; i <= max; i++ {
		text, calls := ask(msgs, i == max) // 触顶进最终模式
		if len(calls) == 0 || i == max { return text }
		msgs = append(msgs, Msg{"assistant", text})
		for _, c := range calls {
			out, err := tools[c.Name](c.Args)
			if err != nil { out = "tool failed: " + err.Error() } // 错误转文本，不抛
			msgs = append(msgs, Msg{"tool", out})
		}
	}
	return "budget exhausted"
}

func main() {
	tools := map[string]Tool{"quote": func(a map[string]any) (string, error) {
		return fmt.Sprintf("[e1] %v 620.10", a["symbol"]), nil
	}}
	step := 0
	ask := func(_ []Msg, final bool) (string, []Call) {
		step++
		if step == 1 && !final { return "", []Call{{"quote", map[string]any{"symbol": "QQQ"}}} }
		return "结论：QQQ 620.10（[e1]）", nil
	}
	fmt.Println(loop(ask, tools, "QQQ 现在什么情况？", 8))
}
