import { guard } from '@/lib/auth';
import { fail, safe } from '@/lib/api';
import { cleanProjectInput, linkItems } from '@/lib/project-input';
import { getRow, updateData, deleteRow, removeFiles, saveOrder } from '@/lib/store';

export const runtime = 'nodejs';

export async function PUT(request, { params }) {
  return safe(async () => {
    const denied = await guard(request); if (denied) return denied;
    const { id } = await params;
    const v = cleanProjectInput(await request.json().catch(() => ({})));
    if (v.error) return fail(v.error);
    const { links, ...fields } = v;
    const out = await updateData(id, (d) => {
      Object.assign(d, fields);
      d.media = [...(d.media || []).filter((m) => m.kind !== 'link'), ...linkItems(links)];
      return d;
    });
    if (!out) return fail('Project not found.', 404);
    return Response.json({ ok: true });
  });
}

export async function DELETE(request, { params }) {
  return safe(async () => {
    const denied = await guard(request); if (denied) return denied;
    const { id } = await params;
    const row = await getRow(id);
    if (!row) return fail('Project not found.', 404);
    await deleteRow(id);
    await removeFiles(row.data?.media || []);
    return Response.json({ ok: true });
  });
}

// Drag and drop saves:
//   POST /api/projects/order   { ids: [project ids] }   the order of the projects on the website
//   POST /api/projects/<id>    { ids: [media ids] }     the order of that project's photos or videos
export async function POST(request, { params }) {
  return safe(async () => {
    const denied = await guard(request); if (denied) return denied;
    const { id } = await params;
    const b = await request.json().catch(() => ({}));
    const ids = Array.isArray(b.ids) ? b.ids.map(String) : [];
    if (!ids.length || ids.length > 500) return fail('Bad order.');
    if (id === 'order') {
      if (ids.some((x) => !/^[a-f0-9]{12}$/.test(x))) return fail('Bad order.');
      await saveOrder(ids);
      return Response.json({ ok: true });
    }
    if (ids.some((x) => !/^[a-f0-9]{24}$/.test(x))) return fail('Bad order.');
    const out = await updateData(id, (d) => {
      ids.forEach((mid, i) => { const m = (d.media || []).find((x) => x.id === mid); if (m && m.kind !== 'link') m.position = i; });
      return d;
    });
    if (!out) return fail('Project not found.', 404);
    return Response.json({ ok: true });
  });
}