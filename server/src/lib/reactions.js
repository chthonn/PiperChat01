export function toggleReactionEntry(reactions, emoji, userId) {
  const normalizedUserId = String(userId);
  const list = Array.isArray(reactions) ? reactions : [];
  const existing = list.find((entry) => entry.emoji === emoji);

  if (!existing) {
    list.push({ emoji, users: [normalizedUserId] });
    return { reactions: list, action: "add" };
  }

  const users = Array.isArray(existing.users) ? existing.users : [];
  const index = users.findIndex((user) => String(user) === normalizedUserId);

  if (index >= 0) {
    users.splice(index, 1);
    existing.users = users;
    return {
      reactions:
        users.length > 0
          ? list
          : list.filter((entry) => entry.emoji !== emoji),
      action: "remove",
    };
  }

  users.push(normalizedUserId);
  existing.users = users;
  return { reactions: list, action: "add" };
}

export function serializeReactions(reactions) {
  return (Array.isArray(reactions) ? reactions : []).map((entry) => ({
    emoji: entry.emoji,
    users: (Array.isArray(entry.users) ? entry.users : []).map(String),
  }));
}
