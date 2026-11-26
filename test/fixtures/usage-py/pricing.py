from openfeature import api

client = api.get_client()
RATE_FLAG = "discount_rate"


class Plans:
    TEAM = "team"


def quote(context):
    rate = client.get_float_value(RATE_FLAG, 0.0, context)
    tier = client.get_string_value("shipping_tier", default_value="standard")
    if tier == "Express":
        return 1
    if client.get_integer_value("max_items", 10) in (25, 50):
        return 2
    match client.get_string_value("plan", "free"):
        case "pro" | Plans.TEAM:
            return 3
        case None:
            return 4
    return rate


def not_certain(context, other):
    changing = client.get_string_value("plan", "free")
    changing = "x"
    # Neither is recorded: a variable on the other side, and a reassigned name.
    return client.get_string_value("plan", "free") == other or changing == "enterprise"


def sdk(flags):
    flag = flags.get_flag("checkout_button")
    if flag.value == "buy-now":
        return "Buy now"
    if flag.variant == "buy_now":
        return "Buy now!"
    if flags.get_feature_value("max_items") is None:
        return None
    return "Checkout"
