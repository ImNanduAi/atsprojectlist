import { guard } from '@/lib/auth';
import { fail, safe } from '@/lib/api';
import { cleanProjectInput, linkItems } from '@/lib/project-input';
import { checkMedia } from '@/lib/media-check';
import { insertProject, newId } from '@/lib/store';

export const runtime = 'nodejs';

// Creates a project together with the media the browser has already uploaded: one save in total.
export async function POST(request) {
  return safe(async () => {
    const denied = await guard(request); if (denied) return denied;
    const b = await request.json().catch(() => ({}));
    const v = cleanProjectInput(b);
    if (v.error) return fail(v.error);
    const m = checkMedia(b.media);
    if (m.error) return fail(m.error);
    const id = newId(6);
    const now = Date.now();
    const { links, ...fields } = v;
    await insertProject({ id, created_at: now, updated_at: now, data: { ...fields, media: [...linkItems(links), ...m.items] } });
    return Response.json({ id });
  });
}