import re
from dataclasses import dataclass


@dataclass(frozen=True)
class RedFlagResult:
    triggered: bool
    category: str | None = None


_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("chest_pain", re.compile(r"\b(chest pain|seene mein dard|heart attack|angina)\b", re.I)),
    ("breathing_difficulty", re.compile(r"\b(can'?t breathe|saans nahi|shortness of breath|breathing difficulty)\b", re.I)),
    ("heavy_bleeding", re.compile(r"\b(heavy bleeding|bahut khoon|uncontrolled bleeding)\b", re.I)),
    ("unconscious", re.compile(r"\b(unconscious|behosh|fainted|not waking up)\b", re.I)),
    ("allergic_reaction", re.compile(r"\b(throat swelling|anaphylaxis|gala sooj)\b", re.I)),
]


def check_red_flags(text: str) -> RedFlagResult:
    """Fast deterministic pre-filter that runs before any LLM call."""
    for category, pattern in _PATTERNS:
        if pattern.search(text):
            return RedFlagResult(triggered=True, category=category)
    return RedFlagResult(triggered=False)
