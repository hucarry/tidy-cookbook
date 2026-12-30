export type CategoryId =
  | "meat"
  | "seafood"
  | "veggie"
  | "staple"
  | "dessert"
  | "diet"
  | "breakfast"
  | "drink"
  | "lazy";

export type SubId =
  | "pork"
  | "beef"
  | "chicken"
  | "shrimp"
  | "fish"
  | "shellfish"
  | "crab"
  | "egg"
  | "tofu"
  | "greens"
  | "soup"
  | "rice"
  | "noodle"
  | "sweet"
  | "snack"
  | "light"
  | "bf_cn"
  | "bf_west"
  | "syrup"
  | "juice"
  | "eatout"
  | "teashop";

export type IngredientGroup = {
  group: "主料" | "辅料" | "调料";
  items: { name: string; amount: string }[];
};

/** 列表、抽菜卡片和详情图分别使用带内容版本的 URL。 */
export type DishImages = { thumb: string; card: string; detail: string };

export type Dish = {
  id: string;
  name: string;
  desc: string;
  category: CategoryId;
  sub: SubId;
  spicy: 0 | 1 | 2 | 3;
  tags: string[];
  ingredients: IngredientGroup[];
  steps: string[];
  /** 全拼，用于搜索 */
  pinyin: string;
  /** 首字母，用于搜索 */
  initials: string;
  images?: DishImages;
};

export type Category = {
  id: CategoryId;
  name: string;
  subs: { id: SubId; name: string }[];
};
