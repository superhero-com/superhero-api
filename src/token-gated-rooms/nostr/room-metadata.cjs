function metadataTags(groupId, { name, about, isPrivate }) {
  const tags = [['h', groupId]];
  if (name !== undefined) tags.push(['name', name]);
  if (about !== undefined) tags.push(['about', about]);
  if (isPrivate !== null) tags.push(isPrivate ? ['private'] : ['public']);
  tags.push(['closed']);
  return tags;
}

function roomVisibility(tags) {
  const isPrivate = tags?.some(([key]) => key === 'private');
  const isPublic = tags?.some(([key]) => key === 'public');
  return isPrivate === isPublic ? null : isPrivate;
}

function matchesRoomMetadata(tags, desired) {
  const visibility = roomVisibility(tags);
  if (visibility == null || !tags.some(([key]) => key === 'closed'))
    return false;
  if (tags.some(([key]) => key === 'open')) return false;
  if (desired.isPrivate != null && visibility !== desired.isPrivate)
    return false;
  return ['name', 'about'].every(
    (field) =>
      desired[field] === undefined ||
      tags.some(([key, value]) => key === field && value === desired[field]),
  );
}

async function reconcileRoomMetadata({ read, load, beforeEdit, edit }) {
  const current = await read();
  let desired = await load();
  if (!desired || matchesRoomMetadata(current, desired))
    return desired ? 'unchanged' : 'cancelled';

  if (beforeEdit) {
    await beforeEdit();
    desired = await load();
    if (!desired || matchesRoomMetadata(current, desired))
      return desired ? 'unchanged' : 'cancelled';
  }

  await edit(desired);
  if (!matchesRoomMetadata(await read(), desired)) {
    throw new Error('39000 does not confirm the requested metadata');
  }
  return 'updated';
}

module.exports = {
  metadataTags,
  roomVisibility,
  matchesRoomMetadata,
  reconcileRoomMetadata,
};
