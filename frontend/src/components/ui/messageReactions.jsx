import { useEffect, useRef, useState } from "react";
import { SmilePlus } from "lucide-react";

const QUICK_EMOJIS = ["👍", "❤️", "😂", "😮", "😢", "🎉", "🔥"];

export function ReactionButton({ onToggle }) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerRef = useRef(null);

  useEffect(() => {
    if (!pickerOpen) {
      return;
    }

    const handleMouseDown = (event) => {
      if (pickerRef.current && !pickerRef.current.contains(event.target)) {
        setPickerOpen(false);
      }
    };
    const handleKeyDown = (event) => {
      if (event.key === "Escape") {
        setPickerOpen(false);
      }
    };

    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [pickerOpen]);

  return (
    <div ref={pickerRef} className="relative">
      <button
        type="button"
        onClick={() => setPickerOpen((open) => !open)}
        title="Add reaction"
        aria-label="Add reaction"
        aria-expanded={pickerOpen}
        className="rounded-lg border border-white/10 bg-white/5 p-1.5 text-white/60 opacity-0 transition hover:bg-white/10 hover:text-white group-hover:opacity-100 group-focus-within:opacity-100"
      >
        <SmilePlus className="h-4 w-4" />
      </button>
      {pickerOpen ? (
        <div
          role="menu"
          className="absolute left-0 top-full z-30 mt-1.5 flex gap-0.5 rounded-2xl border border-white/10 bg-zinc-950/95 p-1.5 shadow-soft backdrop-blur"
        >
          {QUICK_EMOJIS.map((emoji) => (
            <button
              key={emoji}
              type="button"
              role="menuitem"
              aria-label={`React with ${emoji}`}
              onClick={() => {
                setPickerOpen(false);
                onToggle(emoji);
              }}
              className="rounded-xl px-1.5 py-1 text-lg leading-none transition hover:bg-white/10"
            >
              {emoji}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function MessageReactions({
  reactions = [],
  currentUserId,
  onToggle,
  align = "start",
}) {
  const visible = (reactions || []).filter(
    (entry) => Array.isArray(entry.users) && entry.users.length > 0,
  );

  if (visible.length === 0) {
    return null;
  }

  return (
    <div
      className={`mt-1 flex flex-wrap items-center gap-1 ${
        align === "end" ? "justify-end" : ""
      }`}
    >
      {visible.map((entry) => {
        const reacted = entry.users.some(
          (userId) => String(userId) === String(currentUserId),
        );
        return (
          <button
            key={entry.emoji}
            type="button"
            onClick={() => onToggle(entry.emoji)}
            title={`${entry.users.length} reaction${entry.users.length > 1 ? "s" : ""}`}
            aria-label={`Toggle ${entry.emoji} reaction`}
            aria-pressed={reacted}
            className={[
              "inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 transition",
              reacted
                ? "border-brand-300/50 bg-brand-300/15 text-white"
                : "border-white/10 bg-white/5 text-white/70 hover:bg-white/10",
            ].join(" ")}
          >
            <span className="text-sm leading-none">{entry.emoji}</span>
            <span className="text-[11px] font-bold">{entry.users.length}</span>
          </button>
        );
      })}
    </div>
  );
}

export default MessageReactions;
