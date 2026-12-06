/** Playlist dialogs: name (create / rename), delete confirmation, and the "Add to playlist" picker. */
import { useState } from "react";
import type { SongEntry } from "../../../chart/types";
import { Modal, Button } from "../../components";
import { IconCheck, IconPlus, IconTrash } from "../../Icons";
import { useLibraryPrefs } from "../../../state/libraryPrefs";
import { toast } from "../../../state/toasts";
import { useT } from "../../../i18n";
import { IconPlaylist } from "./icons";

export function PlaylistNameDialog({
  open,
  title,
  initial,
  submitLabel,
  onSubmit,
  onClose,
}: {
  open: boolean;
  title: string;
  initial: string;
  submitLabel: string;
  onSubmit(name: string): void;
  onClose(): void;
}) {
  return (
    <Modal open={open} onClose={onClose} title={title} className="pl-dialog">
      {open && <NameForm initial={initial} submitLabel={submitLabel} onSubmit={onSubmit} onClose={onClose} />}
    </Modal>
  );
}

function NameForm({ initial, submitLabel, onSubmit, onClose }: { initial: string; submitLabel: string; onSubmit(name: string): void; onClose(): void }) {
  const t = useT();
  const [name, setName] = useState(initial);
  const submit = () => {
    if (!name.trim()) return;
    onSubmit(name.trim());
    onClose();
  };
  return (
    <form
      className="pl-dialog__body"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <input
        className="k-input"
        aria-label={t("library.playlistName")}
        value={name}
        maxLength={40}
        data-autofocus=""
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setName(e.target.value)}
      />
      <div className="row pl-dialog__actions">
        <Button variant="primary" type="submit" disabled={!name.trim()}>
          {submitLabel}
        </Button>
        <Button variant="ghost" onClick={onClose}>
          {t("common.cancel")}
        </Button>
      </div>
    </form>
  );
}

export function DeletePlaylistDialog({ name, open, onConfirm, onClose }: { name: string; open: boolean; onConfirm(): void; onClose(): void }) {
  const t = useT();
  return (
    <Modal open={open} onClose={onClose} title={t("library.deletePlaylist")} className="pl-dialog">
      <div className="pl-dialog__body">
        <p>{t("library.deleteConfirm", { name })}</p>
        <div className="row pl-dialog__actions">
          <Button
            variant="danger"
            icon={<IconTrash />}
            onClick={() => {
              onConfirm();
              onClose();
            }}
          >
            {t("library.delete")}
          </Button>
          <Button variant="ghost" onClick={onClose} autoFocusNav>
            {t("common.cancel")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** Pick playlists for one song: each row toggles membership; "New playlist" creates one with the song in it. */
export function PlaylistPicker({ entry, open, onClose }: { entry: SongEntry; open: boolean; onClose(): void }) {
  const t = useT();
  const playlists = useLibraryPrefs((s) => s.playlists);
  const prefs = useLibraryPrefs.getState;
  const [naming, setNaming] = useState(false);
  return (
    <>
      <Modal open={open && !naming} onClose={onClose} title={t("library.pickerTitle", { title: entry.song.header.title })} className="pl-dialog">
        <div className="pl-dialog__body">
          {playlists.length === 0 && <p className="muted">{t("library.noPlaylists")}</p>}
          <div className="pl-picker" role="group" aria-label={t("library.playlists")}>
            {playlists.map((p, i) => {
              const inIt = p.songIds.includes(entry.id);
              return (
                <button
                  key={p.id}
                  type="button"
                  className="pl-picker__opt"
                  aria-pressed={inIt}
                  data-autofocus={i === 0 ? "" : undefined}
                  onClick={() => {
                    if (inIt) {
                      prefs().removeFromPlaylist(p.id, entry.id);
                      toast(t("library.removedFrom", { name: p.name }), "ok");
                    } else {
                      prefs().addToPlaylist(p.id, entry.id);
                      toast(t("library.addedTo", { name: p.name }), "ok");
                    }
                  }}
                >
                  <span className="pl-picker__icon">{inIt ? <IconCheck /> : <IconPlaylist />}</span>
                  <span className="pl-picker__name">{p.name}</span>
                  <span className="muted">{t("common.songs", { count: p.songIds.length })}</span>
                </button>
              );
            })}
          </div>
          <div className="row pl-dialog__actions">
            <Button variant="cyan" icon={<IconPlus />} onClick={() => setNaming(true)} autoFocusNav={playlists.length === 0}>
              {t("library.newPlaylist")}
            </Button>
            <Button variant="ghost" onClick={onClose}>
              {t("common.done")}
            </Button>
          </div>
        </div>
      </Modal>
      <PlaylistNameDialog
        open={open && naming}
        title={t("library.newPlaylist")}
        initial={t("library.playlistDefaultName")}
        submitLabel={t("library.create")}
        onSubmit={(name) => {
          const p = prefs().createPlaylist(name, entry.id);
          toast(t("library.addedTo", { name: p.name }), "ok");
          onClose(); // done: back to the song sheet
        }}
        onClose={() => setNaming(false)}
      />
    </>
  );
}
