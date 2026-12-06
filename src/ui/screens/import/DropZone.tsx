import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../../components";
import { IconImport } from "../../Icons";
import { toast } from "../../../state/toasts";
import { AUDIO_EXTS, isAudioName, pickAudioPaths, srcFromFile, srcFromPath, type AudioSrc } from "./sources";

/**
 * "Attach files" button + drop target. Desktop: native picker and Tauri drag-drop (absolute paths);
 * web: <input type=file> and HTML5 drop. Only audio files are accepted.
 */
export function DropZone({
  desktop,
  onAdd,
  label,
  children,
  compact,
}: {
  desktop: boolean;
  onAdd: (srcs: AudioSrc[]) => void;
  label: string;
  children?: ReactNode;
  compact?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const onAddRef = useRef(onAdd);
  onAddRef.current = onAdd;

  useEffect(() => {
    if (!desktop) return;
    let un: (() => void) | undefined;
    let cancelled = false;
    import("@tauri-apps/api/webview")
      .then(({ getCurrentWebview }) =>
        getCurrentWebview().onDragDropEvent((ev) => {
          const t = ev.payload.type;
          if (t === "enter" || t === "over") setOver(true);
          else if (t === "leave") setOver(false);
          else if (t === "drop") {
            setOver(false);
            const audio = ev.payload.paths.filter(isAudioName);
            if (audio.length) onAddRef.current(audio.map(srcFromPath));
          }
        }),
      )
      .then((u) => (cancelled ? u() : (un = u)))
      .catch(() => {});
    return () => {
      cancelled = true;
      un?.();
    };
  }, [desktop]);

  const pick = async () => {
    if (!desktop) return input.current?.click();
    try {
      const p = await pickAudioPaths(true);
      if (p.length) onAdd(p.map(srcFromPath));
    } catch (e) {
      toast(String((e as Error)?.message ?? e), "error");
    }
  };

  return (
    <div
      className={`dropzone${over ? " is-over" : ""}${compact ? " dropzone--compact" : ""}`}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        e.stopPropagation();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        e.stopPropagation(); // keep the window-level UltraStar folder drop handler out of it
        setOver(false);
        const files = Array.from(e.dataTransfer.files).filter((f) => isAudioName(f.name));
        if (files.length) onAdd(files.map(srcFromFile));
      }}
    >
      <input
        ref={input}
        type="file"
        accept={AUDIO_EXTS.map((x) => "." + x).join(",")}
        multiple
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          if (files.length) onAdd(files.map(srcFromFile));
          e.target.value = "";
        }}
      />
      <Button icon={<IconImport />} onClick={pick}>
        {label}
      </Button>
      <div className="dropzone__text">{children}</div>
    </div>
  );
}
