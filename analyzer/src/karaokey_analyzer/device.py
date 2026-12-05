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
    """Device string for torch-based steps (CTC aligner). DirectML for torch is not used: CPU unless CUDA."""
    try:
        import torch  # type: ignore

        if torch.cuda.is_available() and os.environ.get("KARAOKEY_DEVICE", "").lower() != "cpu":
            return "cuda"
    except Exception:
        pass
    return "cpu"
