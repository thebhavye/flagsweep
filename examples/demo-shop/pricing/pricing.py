"""The shop's pricing service. Reads its flags through OpenFeature with
Flagsmith's provider, the way Flagsmith's own backend does."""

from openfeature import api
from openfeature.evaluation_context import EvaluationContext

SHIPPING = 4.99


def quote(cart_total: float, user_id: str) -> dict:
    client = api.get_client()
    context = EvaluationContext(targeting_key=user_id)

    discount = client.get_integer_value("discount_percent", 0, context)
    total = cart_total * (1 - discount / 100)

    if client.get_boolean_value("free_shipping", False, context):
        shipping = 0.0
    else:
        shipping = SHIPPING

    tier = client.get_string_value("shipping_tier", "standard", context)
    if tier == "Express":
        eta_days = 1
    else:
        eta_days = 5

    return {"total": round(total + shipping, 2), "discount": discount, "eta_days": eta_days}
