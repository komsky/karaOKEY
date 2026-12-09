"""Compute device detection: DirectML (Windows, any DX12 GPU incl. Intel Arc) > CUDA > CPU."""
from __future__ import annotations

import functools
import logging
import os

log = logging.getLogger(__name__)


@functools.lru_cache(maxsize=1)
def ort_providers() -> list[str]:
    try:
        import onnxruntime as ort  # type: ignore

        return list(ort.get_available_providers())
    except Exception as e:  # pragma: no cover - depends on platform DLLs
        log.warning("onnxruntime unavailable: %s", e)
        return []


def pick_device() -> str:
    forced = os.environ.get("KARAOKEY_DEVICE", "").strip().lower()
    if forced in ("cpu", "dml", "cuda"):
        return forced
    prov = ort_providers()
    if "DmlExecutionProvider" in prov:
        return "dml"
    if "CUDAExecutionProvider" in prov:
        return "cuda"
    return "cpu"


def ort_provider_list(device: str | None = None) -> list[str]:
    device = device or pick_device()
    prov = ort_providers()
    if device == "dml" and "DmlExecutionProvider" in prov:
        return ["DmlExecutionProvider", "CPUExecutionProvider"]
    if device == "cuda" and "CUDAExecutionProvider" in prov:
        return ["CUDAExecutionProvider", "CPUExecutionProvider"]
    return ["CPUExecutionProvider"]


def torch_device() -> str:
    """Device for torch-based steps (MMS CTC aligner, Qwen3-ASR lyrics, RoFormer separation).

    CUDA when present; Intel XPU (Arc / Core Ultra iGPU) when torch was installed with XPU support
    (`torch.xpu.is_available()`, the pytorch.org XPU wheels); else CPU. `KARAOKEY_DEVICE=cpu` forces CPU,
    `KARAOKEY_TORCH_DEVICE=cpu|cuda|xpu` picks one explicitly."""
    explicit = os.environ.get("KARAOKEY_TORCH_DEVICE", "").strip().lower()
    if os.environ.get("KARAOKEY_DEVICE", "").strip().lower() == "cpu" and not explicit:
        return "cpu"
    try:
        import torch  # type: ignore

        if explicit in ("cpu", "cuda", "xpu"):
            return explicit
        if torch.cuda.is_available():
            return "cuda"
        xpu = getattr(torch, "xpu", None)
        if xpu is not None and xpu.is_available():
            return "xpu"
    except Exception:
        pass
    return "cpu"


def accelerator_summary() -> dict:
    """What each kind of model runs on, for the analyzer status / diagnostics."""
    return {"onnx": pick_device(), "torch": torch_device()}
