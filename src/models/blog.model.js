import { createSqlRepository } from "../db/sqlRepository.js";
import { cleanHtml } from "../utils/cleanHtml.js";

export const BlogCategoryModel = createSqlRepository("blog_categories");

const posts = createSqlRepository("blog_posts", { jsonColumns: ["tags"] });
/** An article with its HTML made safe. */
const safe = (post) => (post?.content === undefined || post === null ? post : { ...post, content: cleanHtml(post.content) });

/** Articles: their HTML is made safe when saved, and again when read (for those saved before this was done). */
export const BlogPostModel = {
  ...posts,
  list: async (...args) => (await posts.list(...args)).map(safe),
  findById: async (id) => safe(await posts.findById(id)),
  findOne: async (...args) => safe(await posts.findOne(...args)),
  create: (data) => posts.create(safe(data)),
  update: async (id, patch) => safe(await posts.update(id, safe(patch))),
};
