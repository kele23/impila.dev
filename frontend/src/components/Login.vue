<template>
    <div class="form-container">
        <div class="form">
            <form @submit.prevent="submit">
                <div class="mb-3"></div>

                <div v-if="!tokenRequired" class="mb-3 text-left">
                    <label for="floatingInput" class="field-label">{{ $t("Username") }}</label>
                    <input id="floatingInput" v-model="username" type="text" class="input" placeholder="Username" autocomplete="username" required>
                </div>

                <div v-if="!tokenRequired" class="mb-3 text-left">
                    <label for="floatingPassword" class="field-label">{{ $t("Password") }}</label>
                    <input id="floatingPassword" v-model="password" type="password" class="input" placeholder="Password" autocomplete="current-password" required>
                </div>

                <div v-if="tokenRequired">
                    <div class="mb-3 text-left">
                        <label for="otp" class="field-label">{{ $t("Token") }}</label>
                        <input id="otp" v-model="token" type="text" maxlength="6" class="input" placeholder="123456" autocomplete="one-time-code" required>
                    </div>
                </div>

                <div class="mb-3 mt-3 flex justify-center">
                    <label class="flex items-center gap-2 text-[0.875rem] text-ink" for="remember">
                        <input id="remember" v-model="$root.remember" type="checkbox" value="remember-me" class="checkbox">
                        {{ $t("Remember me") }}
                    </label>
                </div>
                <button class="w-100 btn action-btn is-primary justify-content-center" type="submit" :disabled="processing">
                    {{ $t("Login") }}
                </button>

                <div v-if="res && !res.ok" class="login-error mt-3" role="alert">
                    {{ $t(res.msg) }}
                </div>
            </form>
        </div>
    </div>
</template>

<script>
export default {
    data() {
        return {
            processing: false,
            username: "",
            password: "",
            token: "",
            res: null,
            tokenRequired: false,
        };
    },

    mounted() {
        document.title += " - Login";
    },

    unmounted() {
        document.title = document.title.replace(" - Login", "");
    },

    methods: {
        /**
         * Submit the user details and attempt to log in
         * @returns {void}
         */
        submit() {
            this.processing = true;

            this.$root.login(this.username, this.password, this.token, (res) => {
                this.processing = false;

                if (res.tokenRequired) {
                    this.tokenRequired = true;
                } else {
                    this.res = res;
                }
            });
        },

    },
};
</script>

<style lang="scss" scoped>
.form-container {
    display: flex;
    align-items: center;
    padding-top: 40px;
    padding-bottom: 40px;
}

.login-error {
    padding: 0.5rem 0.75rem;
    font-size: 0.8125rem;
    text-align: center;
    border: 1px solid rgba(244, 63, 94, 0.4);
    border-radius: var(--radius-row);
    background-color: rgba(244, 63, 94, 0.12);
    color: #fda4af;
}

.form {
    width: 100%;
    max-width: 330px;
    padding: 15px;
    margin: auto;
    text-align: center;
}
</style>
