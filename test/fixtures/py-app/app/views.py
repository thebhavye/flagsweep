from flagsmith import Flagsmith

from .flag_names import NEW_CHECKOUT, Flags

flagsmith = Flagsmith(environment_key="ser.xxx")
LIMIT = "max_items"


def checkout(request, beta: bool):
    flags = flagsmith.get_identity_flags(request.user.id)
    if flags.is_feature_enabled(NEW_CHECKOUT):
        return "new"
    limit = flags.get_feature_value(LIMIT)
    dark = flags.is_feature_enabled(Flags.DARK_MODE.value)
    search = flags.is_feature_enabled(Flags.SEARCH)
    which = flags.is_feature_enabled("beta_a" if beta else "beta_b")
    exp = flagsmith.get_experiment_flag("checkout_button", identifier="u1")
    return limit, dark, search, which, exp


def dynamic(flags, name):
    return flags.is_feature_enabled(f"beta_{name}")


def kw(flags):
    return flags.get_flag(feature_name="legacy_banner")
