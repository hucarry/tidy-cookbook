import assert from "node:assert/strict";
import test from "node:test";
import { memo } from "react";
import * as jsx from "react/jsx-runtime";
import { searchDishes } from "../src/lib/search.ts";
import { load } from "./meal-test-utils.mjs";

// 浅渲染选菜层，保留真实的输入 / 翻页事件和状态，省去布局、图片和滚动。
function picker() {
  const state = [];
  let cursor, nodes;
  const react = {
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = typeof initial === "function" ? initial() : initial;
      return [state[i], (next) => { state[i] = typeof next === "function" ? next(state[i]) : next; }];
    },
    useRef: (current) => ({ current }), useMemo: (fn) => fn(), useCallback: (fn) => fn,
    useEffect() {}, useLayoutEffect() {}, useEffectEvent: (fn) => fn, memo,
  };
  function render(type, props) {
    if (typeof type === "function") return type(props);
    nodes.push({ type, ...props });
  }
  const dishes = Array.from({ length: 121 }, (_, i) => ({
    id: String(i + 1), name: String(i + 1).padStart(3, "0"),
    tags: ["菜", ...(i < 72 ? ["盐"] : []), ...(i < 60 ? ["米"] : [])],
    initials: "", pinyin: "", desc: "", ingredients: [],
  }));
  const { DishPickerSheet } = load("../src/components/dish-picker-sheet.tsx", {
    react, "react/jsx-runtime": { jsx: render, jsxs: render }, "@phosphor-icons/react": {},
    "@/lib/use-back-close": { useBackClose() {} }, "./dish-card": { useDishActionFocus() {} },
    "@/data/dishes": { dishes, categories: [], sections: [{ key: "rice", category: "staple", dishes: [] }] },
    "@/lib/theme": { catTheme: { staple: {} } },
    "@/lib/search": { searchDishes },
  });
  return () => {
    cursor = 0;
    nodes = [];
    DishPickerSheet({ open: true, items: [] });
    return {
      search: (value) => nodes.find((n) => n.type === "input").onChange({ target: { value } }),
      clear: nodes.find((n) => n["aria-label"] === "清空")?.onClick,
      more: nodes.find((n) => n.type === "button" && String(n.children).includes("继续显示"))?.onClick,
      ids: nodes.filter((n) => n.dish).map((n) => n.dish.id),
    };
  };
}

test("选菜每次追加 60 道，换词和清空重置分页，尾页不显示继续按钮", () => {
  const render = picker();
  render().search("盐");
  assert.equal(render().ids.length, 60);
  render().more();
  assert.equal(render().ids.length, 72);
  assert.equal(render().more, undefined);

  render().search("菜");
  assert.equal(render().ids.length, 60);
  render().more();
  assert.equal(render().ids.length, 120);
  render().more();
  assert.deepEqual(render().ids, Array.from({ length: 121 }, (_, i) => String(i + 1)));
  assert.equal(render().more, undefined);
  render().clear();
  render().search("菜");
  assert.equal(render().ids.length, 60);
  for (const [query, total] of [["米", 60], ["无", 0]]) {
    render().search(query);
    assert.equal(render().ids.length, total);
    assert.equal(render().more, undefined);
  }
});

test("回车和空格只激活有焦点的菜品卡，子按钮保留原生点击且不冒泡", () => {
  const { DishCard } = load("../src/components/dish-card.tsx", {
    "react/jsx-runtime": jsx, "@/lib/ui-store": { useDishSheet: () => () => {} },
    "./dish-action": {}, "./dish-thumb": {}, "./meta": {}, "./rating-badge": {},
  });
  const { onKeyDown } = DishCard({ dish: { id: "1" } }).props;
  let clicks = 0;
  const card = { click: () => clicks++ };
  for (const key of ["Enter", " "]) {
    const event = {
      key, target: {}, currentTarget: card, nativeEvent: {},
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
    };
    onKeyDown(event);
    assert.ok(event.stopped && !event.defaultPrevented);
    onKeyDown({ ...event, target: card, repeat: true });
    onKeyDown({ ...event, target: card, nativeEvent: { isComposing: true } });
    onKeyDown({ ...event, target: card, ctrlKey: true });
    onKeyDown({ ...event, target: card });
  }
  assert.equal(clicks, 2);
});
