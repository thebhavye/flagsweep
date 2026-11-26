"""Checkout views."""
from django.shortcuts import render
from flagsmith import Flagsmith

from .flags import NEW_CHECKOUT, Flags
from .legacy import legacy_checkout, legacy_search
from .pricing import new_total

flagsmith = Flagsmith(environment_key="ser.xxx")
LIMIT_FLAG = "max_items"


def checkout(request):
    flags = flagsmith.get_identity_flags(request.user.id)
    if flags.is_feature_enabled(NEW_CHECKOUT):
        # Totals come from the new pricing service.
        total = new_total(request.cart)
        return render(request, "checkout/new.html", {"total": total})
    total = legacy_checkout(request.cart)
    return render(request, "checkout/legacy.html", {"total": total})


def listing(request):
    flags = flagsmith.get_identity_flags(request.user.id)
    limit = flags.get_feature_value(LIMIT_FLAG)
    items = request.catalog[:limit]
    if not flags.is_feature_enabled("search_v2"):
        results = legacy_search(items)
    elif request.user.is_staff:
        results = staff_search(items)
    else:
        results = search(items)
    return results


def banner(request):
    flags = flagsmith.get_identity_flags(request.user.id)
    promo = flags.get_flag(Flags.PROMO)
    text = promo.value if promo.enabled else ""
    show = request.user.is_authenticated and flags.is_feature_enabled(Flags.PROMO)
    title = "Café — " + ("new" if flags.is_feature_enabled("new_checkout") else "old")
    message = """
        Multi-line
            text keeps its indentation
    """
    return {"text": text, "show": show, "title": title, "message": message}


def experiment(request):
    flag = flagsmith.get_experiment_flag("checkout_button", identifier=str(request.user.id))
    label = "Buy now" if flag.value == "buy_now" else "Checkout"
    flagsmith.track_exposure_event("checkout_button", identifier=str(request.user.id), value=flag.value)
    return label


def debug():
    if True:
        print("a developer's own constant condition")
