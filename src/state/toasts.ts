import { create } from "zustand";

export type ToastKind = "info" | "ok" | "warn" | "error";
export interface Toast {
  id: number;
  kind: ToastKind;
  text: string;
}

interface ToastState {
  toasts: Toast[];
  push(text: string, kind?: ToastKind, ms?: number): void;
  dismiss(id: number): void;
}

let seq = 1;
export const useToasts = create<ToastState>((set, get) => ({
  toasts: [],
  push: (text, kind = "info", ms = 3800) => {
    const id = seq++;
    set((s) => ({ toasts: [...s.toasts.filter((t) => t.text !== text).slice(-1), { id, kind, text }] }));
    setTimeout(() => get().dismiss(id), ms);
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

export const toast = (text: string, kind?: ToastKind, ms?: number) => useToasts.getState().push(text, kind, ms);
