from flagsmith import Flagsmith

from . import flag_names
import app.flag_names as names


def check(flags):
    return flags.is_feature_enabled(flag_names.NEW_CHECKOUT), flags.get_feature_value(names.NEW_CHECKOUT)
