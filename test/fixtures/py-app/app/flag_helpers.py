from flagsmith import Flagsmith

client = Flagsmith(environment_key="ser.xxx")


def flag_on(name, user_id):
    return client.get_identity_flags(user_id).is_feature_enabled(name)


class FeatureGate:
    def __init__(self, user_id):
        self.flags = client.get_identity_flags(user_id)

    def feature_value(self, key):
        return self.flags.get_feature_value(key)


# A wrapper around a wrapper.
def beta_on(user_id, name):
    return flag_on(name, user_id)
