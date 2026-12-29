import { cacheLife, cacheTag } from "next/cache";
import { and, asc, desc, eq, ilike, inArray, isNotNull, or, sql, type SQL } from "drizzle-orm";
import { db, categories, products, productCategories, type Category, type Product } from "@/db";

export type CategoryNode = Category & { count: number; children: CategoryNode[] };
export type ProductCard = Pick<
  Product,
  "id" | "name" | "slug" | "sku" | "price" | "salePrice" | "inStock" | "stockQty" | "material" | "color" | "loadKg"
> & { image: string | null; category: string | null; categoryId: number | null; dims: string | null; hasColors: boolean };

/** "120 × 200 × 50 სმ" from whichever of width/height/depth are set; null when none are. */
export function dimensions(p: { widthCm: number | null; heightCm: number | null; depthCm: number | null }) {
  const parts = [p.widthCm, p.heightCm, p.depthCm];
  if (parts.every((n) => n == null)) return null;
  return parts.map((n) => (n == null ? "-" : String(n))).join(" × ") + " სმ";
}

export type SortKey = "default" | "new" | "price-asc" | "price-desc" | "name";
export const PER_PAGE = 24;

const effectivePrice = sql`coalesce(${products.salePrice}, ${products.price})`;

/** Whole category tree with published-product counts rolled up to every ancestor. */
export async function getCategoryTree() {
  "use cache";
  cacheLife("hours");
  cacheTag("categories", "products");

  const [rows, links] = await Promise.all([
    db.select().from(categories).orderBy(asc(categories.sortOrder), asc(categories.name)),
    db
      .select({ categoryId: productCategories.categoryId, productId: productCategories.productId })
      .from(productCategories)
      .innerJoin(products, eq(products.id, productCategories.productId))
      .where(eq(products.published, true)),
  ]);

  const byId = new Map<number, CategoryNode>(rows.map((c) => [c.id, { ...c, count: 0, children: [] }]));
  const roots: CategoryNode[] = [];
  for (const node of byId.values()) {
    const parent = node.parentId ? byId.get(node.parentId) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }

  // A product counts once per category even if it is linked to several of its descendants.
  const sets = new Map<number, Set<number>>();
  for (const { categoryId, productId } of links) {
    for (let c = byId.get(categoryId); c; c = c.parentId ? byId.get(c.parentId) : undefined) {
      if (!sets.has(c.id)) sets.set(c.id, new Set());
      sets.get(c.id)!.add(productId);
    }
  }
  for (const node of byId.values()) node.count = sets.get(node.id)?.size ?? 0;

  const sortTree = (list: CategoryNode[]) => {
    list.sort((a, b) => a.sortOrder - b.sortOrder || b.count - a.count);
    list.forEach((n) => sortTree(n.children));
  };
  sortTree(roots);
  return roots;
}

export function flattenTree(nodes: CategoryNode[]): CategoryNode[] {
  return nodes.flatMap((n) => [n, ...flattenTree(n.children)]);
}

export async function getCategory(slug: string) {
  const all = flattenTree(await getCategoryTree());
  const category = all.find((c) => c.slug === slug);
  if (!category) return null;
  const trail: CategoryNode[] = [];
  for (let c: CategoryNode | undefined = category; c; c = all.find((p) => p.id === c!.parentId)) trail.unshift(c);
  return { category, trail, descendantIds: flattenTree([category]).map((c) => c.id) };
}

export type ProductQuery = {
  categoryIds?: number[];
  q?: string;
  sort?: SortKey;
  page?: number;
  sale?: boolean;
  inStock?: boolean;
  priced?: boolean;
  minPrice?: number;
  maxPrice?: number;
  material?: string;
  color?: string;
};

// Project the thumbnail and variant flag in Postgres. Detail and checkout queries
// still fetch the full product, including its gallery and pricing options.
const cardFields = {
  id: products.id, name: products.name, slug: products.slug, sku: products.sku,
  price: products.price, salePrice: products.salePrice, inStock: products.inStock,
  stockQty: products.stockQty, material: products.material, color: products.color,
  loadKg: products.loadKg, widthCm: products.widthCm, heightCm: products.heightCm,
  depthCm: products.depthCm,
  image: sql<string | null>`${products.images} ->> 0`,
  hasColors: sql<boolean>`jsonb_array_length(${products.colorOptions}) > 0`,
};

type CardRow = Omit<ProductCard, "category" | "categoryId" | "dims"> &
  Pick<Product, "widthCm" | "heightCm" | "depthCm">;

export async function getProducts(query: ProductQuery, pageSize = PER_PAGE) {
  "use cache";
  cacheLife("hours");
  cacheTag("products");

  const { categoryIds, q, sort = "default", page = 1, sale, inStock, priced, minPrice, maxPrice, material, color } = query;
  const where: (SQL | undefined)[] = [eq(products.published, true)];
  if (categoryIds?.length) {
    where.push(
      inArray(
        products.id,
        db
          .select({ id: productCategories.productId })
          .from(productCategories)
          .where(inArray(productCategories.categoryId, categoryIds)),
      ),
    );
  }
  if (q) {
    const term = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
    where.push(or(ilike(products.name, term), ilike(products.sku, term)));
  }
  if (sale) where.push(isNotNull(products.salePrice));
  if (inStock) where.push(eq(products.inStock, true));
  if (priced) where.push(sql`${products.price} > 0`);
  if (minPrice) where.push(sql`${effectivePrice} >= ${minPrice}`);
  if (maxPrice) where.push(sql`${effectivePrice} <= ${maxPrice}`);

  if (material) where.push(eq(products.material, material));
  if (color) where.push(or(eq(products.color, color), sql`${products.colorOptions} @> ${JSON.stringify([{ name: color }])}::jsonb`));

  const order = {
    default: [desc(products.featured), desc(products.inStock), sql`${products.price} = 0`, desc(products.createdAt)],
    new: [desc(products.createdAt)],
    "price-asc": [sql`${products.price} = 0`, asc(effectivePrice)],
    "price-desc": [sql`${products.price} = 0`, desc(effectivePrice)],
    name: [asc(products.name)],
  }[sort];

  const filter = and(...where);
  const [rows, [{ total }]] = await Promise.all([
    db
      .select(cardFields)
      .from(products)
      .where(filter)
      .orderBy(...order, asc(products.id))
      .limit(pageSize)
      .offset((Math.max(1, page) - 1) * pageSize),
    db.select({ total: sql<number>`count(*)::int` }).from(products).where(filter),
  ]);

  return { items: await toCards(rows), total, pages: Math.max(1, Math.ceil(total / pageSize)) };
}

async function toCards(rows: CardRow[]): Promise<ProductCard[]> {
  if (!rows.length) return [];
  const all = flattenTree(await getCategoryTree());
  const links = await db
    .select()
    .from(productCategories)
    .where(inArray(productCategories.productId, rows.map((r) => r.id)));
  // Preserve link order for ties, visiting each product/category link once.
  const byId = new Map(all.map((category) => [category.id, category]));
  const bestByProduct = new Map<number, { categoryId: number; depth: number }>();
  for (const { productId, categoryId } of links) {
    let depth = 0;
    for (let c = byId.get(categoryId); c?.parentId; c = byId.get(c.parentId)) depth++;
    if (depth > (bestByProduct.get(productId)?.depth ?? -1)) {
      bestByProduct.set(productId, { categoryId, depth });
    }
  }
  return rows.map((p) => {
    const best = bestByProduct.get(p.id);
    return {
      id: p.id,
      name: p.name,
      slug: p.slug,
      sku: p.sku,
      price: p.price,
      salePrice: p.salePrice,
      inStock: p.inStock,
      stockQty: p.stockQty,
      material: p.material,
      color: p.color,
      loadKg: p.loadKg,
      dims: dimensions(p),
      hasColors: p.hasColors,
      image: p.image,
      category: best ? (byId.get(best.categoryId)?.name ?? null) : null,
      categoryId: best?.categoryId ?? null,
    };
  });
}

export async function getProduct(slug: string) {
  "use cache";
  cacheLife("hours");
  cacheTag("products");

  const [product] = await db
    .select()
    .from(products)
    .where(and(eq(products.slug, slug), eq(products.published, true)));
  if (!product) return null;

  const links = await db.select().from(productCategories).where(eq(productCategories.productId, product.id));
  const all = flattenTree(await getCategoryTree());
  const linked = links.map((l) => all.find((c) => c.id === l.categoryId)).filter((c): c is CategoryNode => !!c);
  // The breadcrumb follows the deepest category the product sits in.
  const depth = (c: CategoryNode) => {
    let d = 0;
    for (let p: CategoryNode | undefined = c; p?.parentId; p = all.find((x) => x.id === p!.parentId)) d++;
    return d;
  };
  const primary = linked.sort((a, b) => depth(b) - depth(a))[0] ?? null;
  const trail = primary ? (await getCategory(primary.slug))!.trail : [];

  const relatedRows = links.length
    ? await db
        .select(cardFields)
        .from(products)
        .where(and(
          eq(products.published, true),
          sql`${products.id} <> ${product.id}`,
          inArray(
            products.id,
            db.select({ id: productCategories.productId })
              .from(productCategories)
              .where(inArray(productCategories.categoryId, links.map((l) => l.categoryId))),
          ),
        ))
        .orderBy(desc(products.inStock), desc(products.featured), desc(products.createdAt), asc(products.id))
        .limit(6)
    : [];
  const related = await toCards(relatedRows);

  return { product, categories: linked, trail, related };
}

/** Distinct materials and colors of published products, for the catalog filters. */
export async function getFilterOptions() {
  "use cache";
  cacheLife("hours");
  cacheTag("products");
  const [materials, colors] = await Promise.all([
    db
      .selectDistinct({ v: products.material })
      .from(products)
      .where(and(eq(products.published, true), isNotNull(products.material)))
      .orderBy(asc(products.material)),
    db.select({ color: products.color, options: products.colorOptions }).from(products).where(eq(products.published, true)),
  ]);
  const colorNames = new Set(colors.flatMap((c) => [c.color, ...c.options.map((o) => o.name)]).filter((v): v is string => !!v));
  return { materials: materials.map((m) => m.v!).filter(Boolean), colors: [...colorNames].sort((a, b) => a.localeCompare(b)) };
}

/** Products for the home page block: featured first, then newest; up to 24 in stock. */
export async function getHomeProducts() {
  "use cache";
  cacheLife("hours");
  cacheTag("products");
  const rows = await db
    .select(cardFields)
    .from(products)
    .where(and(eq(products.published, true), eq(products.inStock, true)))
    .orderBy(desc(products.featured), desc(products.createdAt), asc(products.id))
    .limit(24);
  return toCards(rows);
}

export async function getHomeSections() {
  "use cache";
  cacheLife("hours");
  cacheTag("products");

  const [latest, sale] = await Promise.all([
    getProducts({ sort: "new", inStock: true, priced: true }, 10),
    getProducts({ sale: true }, 10),
  ]);
  return { latest: latest.items, sale: sale.items };
}

/** Uncached lookup used when pricing an order. */
export function getProductsByIds(ids: number[]) {
  return db
    .select()
    .from(products)
    .where(and(inArray(products.id, ids), eq(products.published, true)));
}

export async function getAllSlugs() {
  "use cache";
  cacheLife("hours");
  cacheTag("products", "categories");
  const [p, c] = await Promise.all([
    db.select({ slug: products.slug, updatedAt: products.updatedAt }).from(products).where(eq(products.published, true)),
    db.select({ slug: categories.slug }).from(categories),
  ]);
  return { products: p, categories: c };
}
