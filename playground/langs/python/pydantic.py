"""The playground's stand-in for the part of pydantic the recipes' steps use: BaseModel (fields from annotations, with
pydantic's lax coercion of text inputs: "3" for an int, "true" for a bool, "1.5" for a float), Field (default,
max_length, min_length, description), model_dump() and ValidationError. It is not pydantic: the real package is not
loaded in the browser (it needs pydantic_core, a compiled extension)."""
from __future__ import annotations

import typing

__all__ = ["BaseModel", "Field", "ValidationError"]

_MISSING = object()


class ValidationError(ValueError):
    pass


class FieldInfo:
    def __init__(self, default=_MISSING, *, default_factory=None, max_length=None, min_length=None, description=None, **_):
        self.default, self.default_factory = default, default_factory
        self.max_length, self.min_length, self.description = max_length, min_length, description


def Field(default=_MISSING, **kw):  # noqa: N802 (pydantic's name)
    return FieldInfo(default, **kw)


_TRUE = {"1", "true", "t", "yes", "y", "on"}
_FALSE = {"0", "false", "f", "no", "n", "off"}


def _coerce(model, name, tp, v):
    def bad(what):
        raise ValidationError(f"1 validation error for {model}\n{name}\n  Input should be {what} [input_value={v!r}]")
    origin = typing.get_origin(tp)
    if tp is typing.Any:
        return v
    if origin is typing.Union:
        args = typing.get_args(tp)
        if v is None and type(None) in args:
            return None
        for a in args:
            if a is type(None):
                continue
            try:
                return _coerce(model, name, a, v)
            except ValidationError:
                pass
        bad("one of " + ", ".join(getattr(a, "__name__", str(a)) for a in args))
    if origin in (list, tuple, set):
        if not isinstance(v, (list, tuple)):
            bad("a valid list")
        (item,) = typing.get_args(tp)[:1] or (typing.Any,)
        return origin(_coerce(model, f"{name}.{i}", item, x) for i, x in enumerate(v))
    if origin is dict:
        if not isinstance(v, dict):
            bad("a valid dictionary")
        k, val = typing.get_args(tp) or (typing.Any, typing.Any)
        return {_coerce(model, name, k, a): _coerce(model, f"{name}.{a}", val, b) for a, b in v.items()}
    if tp is str:
        if not isinstance(v, str):
            bad("a valid string")
        return v
    if tp is bool:
        if isinstance(v, bool):
            return v
        if isinstance(v, int) and v in (0, 1):
            return bool(v)
        if isinstance(v, str) and v.strip().lower() in _TRUE | _FALSE:
            return v.strip().lower() in _TRUE
        bad("a valid boolean")
    if tp is int:
        if isinstance(v, bool):
            return int(v)
        if isinstance(v, int):
            return v
        if isinstance(v, float) and v.is_integer():
            return int(v)
        if isinstance(v, str):
            try:
                return int(v.strip())
            except ValueError:
                bad("a valid integer, unable to parse string as an integer")
        bad("a valid integer")
    if tp is float:
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return float(v)
        if isinstance(v, str):
            try:
                return float(v.strip())
            except ValueError:
                bad("a valid number, unable to parse string as a number")
        bad("a valid number")
    if isinstance(tp, type) and issubclass(tp, BaseModel):
        if isinstance(v, tp):
            return v
        if not isinstance(v, dict):
            bad(f"a valid dictionary or instance of {tp.__name__}")
        return tp(**v)
    return v


class BaseModel:
    """Fields from the class's annotations; BaseModel(**data) checks and coerces them as pydantic's lax mode does."""

    @classmethod
    def _fields(cls):
        hints = typing.get_type_hints(cls)
        out = {}
        for name, tp in hints.items():
            if name.startswith("_") or typing.get_origin(tp) is typing.ClassVar:
                continue
            d = cls.__dict__.get(name, _MISSING)
            for base in cls.__mro__[1:]:
                if d is not _MISSING:
                    break
                d = base.__dict__.get(name, _MISSING)
            info = d if isinstance(d, FieldInfo) else FieldInfo(d)
            out[name] = (tp, info)
        return out

    def __init__(self, **data):
        model = type(self).__name__
        for name, (tp, info) in type(self)._fields().items():
            if name in data:
                v = _coerce(model, name, tp, data[name])
            elif info.default is not _MISSING:
                v = info.default
            elif info.default_factory is not None:
                v = info.default_factory()
            else:
                raise ValidationError(f"1 validation error for {model}\n{name}\n  Field required")
            if isinstance(v, (str, list)) and info.max_length is not None and len(v) > info.max_length:
                raise ValidationError(f"1 validation error for {model}\n{name}\n  should have at most {info.max_length} "
                                      f"{'characters' if isinstance(v, str) else 'items'}")
            if isinstance(v, (str, list)) and info.min_length is not None and len(v) < info.min_length:
                raise ValidationError(f"1 validation error for {model}\n{name}\n  should have at least {info.min_length}")
            object.__setattr__(self, name, v)

    @classmethod
    def model_validate(cls, data):
        return cls(**data)

    def model_dump(self):
        def dump(v):
            if isinstance(v, BaseModel):
                return v.model_dump()
            if isinstance(v, (list, tuple, set)):
                return [dump(x) for x in v]
            if isinstance(v, dict):
                return {k: dump(x) for k, x in v.items()}
            return v
        return {name: dump(getattr(self, name)) for name in type(self)._fields()}

    def __repr__(self):
        return f"{type(self).__name__}(" + ", ".join(f"{k}={v!r}" for k, v in self.model_dump().items()) + ")"

    def __eq__(self, other):
        return type(self) is type(other) and self.model_dump() == other.model_dump()
