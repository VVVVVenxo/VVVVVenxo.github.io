import type { APIRoute } from 'astro';
import { fromHtml } from 'hast-util-from-html';
import { SKIP, visit } from 'unist-util-visit';
import { getAllPosts, type PostItem } from '../lib/posts';

function indexContent(post: PostItem) {
  const sections: { title: string; slug: string; start: number }[] = [];
  const headings = new Map(post.headings.map(h => [h.slug, h.text]));
  let content = '';

  // Keep inline code tokens contiguous and measure anchors in the same text the client searches.
  visit(fromHtml(post.htmlContent, { fragment: true }), node => {
    if (node.type === 'text') {
      content += node.value.replace(/\s+/g, ' ');
    } else if (node.type === 'element') {
      const { tagName, properties } = node;
      if (['script', 'style', 'button'].includes(tagName)) return SKIP;
      if (Array.isArray(properties.className) && properties.className.includes('heading-anchor')) return SKIP;
      if (['p', 'li', 'td', 'th', 'br', 'pre', 'h2', 'h3'].includes(tagName)) content += ' ';

      const slug = String(properties.id || '');
      const title = headings.get(slug);
      if (title) sections.push({ title, slug, start: content.length });
    }
  });
  return { content, sections };
}

export const GET: APIRoute = async () => {
  const posts = await getAllPosts();
  const entries = posts.map(post => ({
    title: post.title,
    url: post.url,
    date: post.dateStr,
    categories: post.categories,
    tags: post.tags,
    ...indexContent(post),
  }));

  return new Response(JSON.stringify(entries), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
};
