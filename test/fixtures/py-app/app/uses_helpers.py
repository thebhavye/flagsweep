from . import flag_helpers
from .flag_helpers import FeatureGate, beta_on, flag_on


def page(user_id):
    a = flag_on("helper_flag", user_id)
    b = flag_helpers.flag_on("module_attr_flag", user_id)
    c = FeatureGate(user_id).feature_value("method_value_flag")
    d = beta_on(user_id, "deep_helper_flag")
    return a, b, c, d


def flag_on_elsewhere(name, user_id):
    # Same name as a wrapper, but a local function in another module: not a flag read.
    return name


def unrelated():
    return flag_on_elsewhere("not_a_flag", 1)
