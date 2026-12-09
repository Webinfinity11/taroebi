"use server";

import bcrypt from "bcryptjs";
import { put } from "@vercel/blob";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { uploadDir } from "@/lib/uploads";
import { and, eq, ne, sql } from "drizzle-orm";
import { updateTag } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { admins, categories, db, orders, productCategories, products, settings } from "@/db";
import { ORDER_STATUSES, slugify } from "@/lib/admin-shared";
import { adjustStock } from "@/lib/stock";
import { sanitizeSection } from "@/lib/content";
import { coordsFromMapLink } from "@/lib/map-link";
import { contentDefaults, HOME_CATEGORIES_KEY, type ContentKey } from "@/lib/content-schema";
import { createSession, destroySession, requireAdmin } from "@/lib/auth";

export type ActionResult = { ok: true; id?: number } | { ok: false; error: string };

const fail = (error: string): ActionResult => ({ ok: false, error });

// ───────── auth ─────────

export async function login(_: unknown, form: FormData): Promise<ActionResult> {
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  const password = String(form.get("password") ?? "");
  const [admin] = await db.select().from(admins).where(eq(admins.email, email));
  // Compare against a dummy hash too, so timing doesn't reveal which emails exist.
  const ok = await bcrypt.compare(password, admin?.passwordHash ?? "$2b$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinva");
  if (!admin || !ok) return fail("ელფოსტა ან პაროლი არასწორია");
  await createSession(admin.id, admin.email);
  redirect("/admin");
}

export async function logout() {
  await destroySession();
  redirect("/admin/login");
}

export async function changePassword(_: unknown, form: FormData): Promise<ActionResult> {
  const session = await requireAdmin();
  const current = String(form.get("current") ?? "");
  const next = String(form.get("next") ?? "");
  if (next.length < 8) return fail("ახალი პაროლი მინიმუმ 8 სიმბოლო უნდა იყოს");
  const [admin] = await db.select().from(admins).where(eq(admins.id, session.id));
  if (!admin || !(await bcrypt.compare(current, admin.passwordHash))) return fail("მიმდინარე პაროლი არასწორია");
  await db.update(admins).set({ passwordHash: await bcrypt.hash(next, 10) }).where(eq(admins.id, admin.id));
  return { ok: true };
}

// ───────── images ─────────

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/avif", "image/gif"];

export async function uploadImage(form: FormData): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  await requireAdmin();
  const file = form.get("file");
  if (!(file instanceof File)) return { ok: false, error: "ფაილი ვერ მოიძებნა" };
  if (!IMAGE_TYPES.includes(file.type)) return { ok: false, error: "მხოლოდ სურათები (JPG, PNG, WEBP)" };
  if (file.size > 6 * 1024 * 1024) return { ok: false, error: "სურათი 6MB-ზე მეტია" };
  const ext = file.name.split(".").pop()?.toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
  // Without a Blob token: files go to UPLOAD_DIR (a Railway volume in production) and are served by /uploads/[name].
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const dir = uploadDir();
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, name), Buffer.from(await file.arrayBuffer()));
    return { ok: true, url: `/uploads/${name}` };
  }
  const blob = await put(`uploads/${Date.now()}.${ext}`, file, { access: "public", addRandomSuffix: true });
  return { ok: true, url: blob.url };
}

// ───────── products ─────────

const money = z.coerce.number().min(0).max(1_000_000);
// Empty form inputs arrive as ""; they mean "not set".
const optionalNumber = (min: number, max: number, int = false) => {
  const n = int ? z.coerce.number().int().min(min).max(max) : z.coerce.number().min(min).max(max);
  return z.union([z.literal(""), z.null(), z.undefined(), n]).optional();
};
const num = (v: "" | null | undefined | number) => (v === "" || v == null ? null : Number(v));
const productSchema = z.object({
  name: z.string().trim().min(2, "მიუთითეთ დასახელება").max(200),
  slug: z.string().trim().max(100).optional(),
  sku: z.string().trim().max(60).optional(),
  price: money,
  salePrice: z.union([z.literal(""), z.null(), money]).optional(),
  inStock: z.boolean(),
  stockQty: z.union([z.literal(""), z.null(), z.coerce.number().int().min(0).max(1_000_000)]).optional(),
  published: z.boolean(),
  featured: z.boolean(),
  summary: z.string().max(5000),
  description: z.string().max(20000),
  material: z.string().trim().max(60).optional(),
  color: z.string().trim().max(60).optional(),
  colorHex: z.string().regex(/^#[0-9a-fA-F]{6}$/, "ფერი არასწორია").nullable(),
  colorOptions: z
    .array(
      z.object({
        title: z.string().trim().max(200),
        name: z.string().trim().min(1, "მიუთითეთ ვარიაციის ფერის დასახელება").max(40),
        hex: z.string().regex(/^#[0-9a-fA-F]{6}$/, "ფერი არასწორია"),
        image: z.string().nullable(),
        price: optionalNumber(0, 1_000_000),
      }),
    )
    .max(30),
  widthCm: optionalNumber(0, 10000),
  heightCm: optionalNumber(0, 10000),
  depthCm: optionalNumber(0, 10000),
  loadKg: optionalNumber(0, 100000, true),
  shelfCount: optionalNumber(0, 1000, true),
  specs: z.array(z.object({ label: z.string().trim().max(80), value: z.string().trim().max(200) })).max(40),
  images: z.array(z.union([z.url(), z.string().regex(/^\/[^/]/)])).max(12),
  categoryIds: z.array(z.number().int()).max(30),
});
export type ProductInput = z.input<typeof productSchema>;

async function uniqueSlug(table: typeof products | typeof categories, base: string, id?: number) {
  const root = base || "item";
  for (let n = 1; ; n++) {
    const slug = n === 1 ? root : `${root}-${n}`;
    const [hit] = await db
      .select({ id: table.id })
      .from(table)
      .where(id ? and(eq(table.slug, slug), ne(table.id, id)) : eq(table.slug, slug));
    if (!hit) return slug;
  }
}

export async function saveProduct(id: number | null, input: ProductInput): Promise<ActionResult> {
  await requireAdmin();
  const parsed = productSchema.safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0].message);
  const d = parsed.data;
  const sale = d.salePrice === "" || d.salePrice == null ? null : Number(d.salePrice);
  if (sale !== null && sale >= d.price) return fail("ფასდაკლებული ფასი ძველ ფასზე ნაკლები უნდა იყოს");

  // The color name identifies the choice in the cart and the order.
  const colorNames = d.colorOptions.map((c) => c.name.toLowerCase());
  if (new Set(colorNames).size < colorNames.length) return fail("ორ ვარიაციას ერთი და იგივე ფერის დასახელება აქვს");

  // SKU identifies a product, so it must stay unique.
  if (d.sku) {
    const [taken] = await db
      .select({ name: products.name })
      .from(products)
      .where(and(sql`lower(trim(${products.sku})) = ${d.sku.toLowerCase()}`, id ? ne(products.id, id) : undefined));
    if (taken) return fail(`SKU „${d.sku}“ უკვე აქვს პროდუქტს „${taken.name}“`);
  }

  const stockQty = d.stockQty === "" || d.stockQty == null ? null : Number(d.stockQty);
  const values = {
    name: d.name,
    slug: await uniqueSlug(products, slugify(d.slug || d.name), id ?? undefined),
    sku: d.sku || null,
    price: d.price,
    salePrice: sale,
    // A tracked stock count decides availability on its own.
    inStock: stockQty === null ? d.inStock : stockQty > 0,
    stockQty,
    published: d.published,
    featured: d.featured,
    summary: d.summary.trim(),
    description: d.description.trim(),
    material: d.material || null,
    color: d.color || null,
    colorHex: d.color ? d.colorHex : null,
    // A color's photo must still be one of the product's images; an empty or zero price means the product's price.
    colorOptions: d.colorOptions.map((c) => ({
      title: c.title || null,
      name: c.name,
      hex: c.hex,
      image: c.image && d.images.includes(c.image) ? c.image : null,
      price: num(c.price) || null,
    })),
    widthCm: num(d.widthCm),
    heightCm: num(d.heightCm),
    depthCm: num(d.depthCm),
    loadKg: num(d.loadKg),
    shelfCount: num(d.shelfCount),
    specs: d.specs.filter((s) => s.label && s.value),
    images: d.images,
    updatedAt: new Date(),
  };

  let productId = id;
  if (id) await db.update(products).set(values).where(eq(products.id, id));
  else [{ id: productId }] = await db.insert(products).values(values).returning({ id: products.id });

  await db.delete(productCategories).where(eq(productCategories.productId, productId!));
  if (d.categoryIds.length)
    await db
      .insert(productCategories)
      .values([...new Set(d.categoryIds)].map((categoryId) => ({ productId: productId!, categoryId })));

  updateTag("products");
  return { ok: true, id: productId! };
}

export async function deleteProduct(id: number): Promise<ActionResult> {
  await requireAdmin();
  await db.delete(products).where(eq(products.id, id));
  updateTag("products");
  return { ok: true };
}

export async function setProductFlag(id: number, flag: "published" | "inStock", value: boolean): Promise<ActionResult> {
  await requireAdmin();
  await db.update(products).set({ [flag]: value, updatedAt: new Date() }).where(eq(products.id, id));
  updateTag("products");
  return { ok: true };
}

// ───────── categories ─────────

const categorySchema = z.object({
  name: z.string().trim().min(2, "მიუთითეთ დასახელება").max(120),
  slug: z.string().trim().max(100).optional(),
  parentId: z.number().int().nullable(),
  description: z.string().max(2000),
  image: z.union([z.url(), z.string().regex(/^\/[^/]/), z.literal(""), z.null()]),
  sortOrder: z.coerce.number().int().min(-1000).max(1000),
});
export type CategoryInput = z.input<typeof categorySchema>;

export async function saveCategory(id: number | null, input: CategoryInput): Promise<ActionResult> {
  await requireAdmin();
  const parsed = categorySchema.safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0].message);
  const d = parsed.data;

  if (id && d.parentId) {
    // Refuse to move a category under itself or one of its own descendants.
    const all = await db.select({ id: categories.id, parentId: categories.parentId }).from(categories);
    for (let p: number | null = d.parentId; p; p = all.find((c) => c.id === p)?.parentId ?? null)
      if (p === id) return fail("კატეგორია საკუთარ ქვეკატეგორიაში ვერ გადავა");
  }

  const values = {
    name: d.name,
    slug: await uniqueSlug(categories, slugify(d.slug || d.name), id ?? undefined),
    parentId: d.parentId,
    description: d.description.trim(),
    image: d.image || null,
    sortOrder: d.sortOrder,
  };
  let categoryId = id;
  if (id) await db.update(categories).set(values).where(eq(categories.id, id));
  else [{ id: categoryId }] = await db.insert(categories).values(values).returning({ id: categories.id });
  updateTag("categories");
  return { ok: true, id: categoryId! };
}

export async function deleteCategory(id: number): Promise<ActionResult> {
  await requireAdmin();
  const [{ children }] = await db
    .select({ children: sql<number>`count(*)::int` })
    .from(categories)
    .where(eq(categories.parentId, id));
  if (children > 0) return fail("ჯერ წაშალეთ ან გადაიტანეთ ქვეკატეგორიები");
  await db.delete(categories).where(eq(categories.id, id));
  updateTag("categories");
  updateTag("products");
  return { ok: true };
}

// ───────── orders ─────────

export async function setOrderStatus(id: number, status: string): Promise<ActionResult> {
  await requireAdmin();
  if (!ORDER_STATUSES.includes(status as (typeof ORDER_STATUSES)[number])) return fail("უცნობი სტატუსი");
  const [order] = await db.select().from(orders).where(eq(orders.id, id));
  if (!order) return fail("შეკვეთა ვერ მოიძებნა");
  if (order.status === status) return { ok: true };
  // Cancelling returns the units to stock; re-opening a cancelled order takes them again.
  const units = order.items.map((i) => ({ productId: i.productId, qty: i.qty }));
  if (status === "cancelled") await adjustStock(units, 1);
  else if (order.status === "cancelled") await adjustStock(units, -1);
  await db.update(orders).set({ status }).where(eq(orders.id, id));
  updateTag("products");
  return { ok: true };
}

// ───────── site content ─────────

export async function saveContent(key: string, value: unknown): Promise<ActionResult> {
  await requireAdmin();
  if (!(key in contentDefaults)) return fail("უცნობი სექცია");
  const clean = sanitizeSection(key as ContentKey, value);
  if (key === "site" && clean.mapUrl) {
    const [saved] = await db.select().from(settings).where(eq(settings.key, "site"));
    if (clean.mapUrl !== saved?.value.mapUrl) {
      const point = await coordsFromMapLink(String(clean.mapUrl));
      if (!point) return fail("რუკის ლინკიდან ლოკაცია ვერ ამოვიცანი. Google Maps-ში: Share → Copy link და ის ჩასვი.");
      Object.assign(clean, point);
    }
  }
  await db
    .insert(settings)
    .values({ key, value: clean })
    .onConflictDoUpdate({ target: settings.key, set: { value: clean, updatedAt: new Date() } });
  updateTag("content");
  return { ok: true };
}

export async function saveHomeCategories(ids: number[]): Promise<ActionResult> {
  await requireAdmin();
  const clean = [...new Set(ids.map(Number).filter(Number.isInteger))].slice(0, 60);
  await db
    .insert(settings)
    .values({ key: HOME_CATEGORIES_KEY, value: { ids: clean } })
    .onConflictDoUpdate({ target: settings.key, set: { value: { ids: clean }, updatedAt: new Date() } });
  updateTag("content");
  return { ok: true };
}

export async function resetContent(key: string): Promise<ActionResult> {
  await requireAdmin();
  if (!(key in contentDefaults)) return fail("უცნობი სექცია");
  await db.delete(settings).where(eq(settings.key, key));
  updateTag("content");
  return { ok: true };
}
