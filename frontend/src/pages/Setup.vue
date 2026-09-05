<template>
    <div class="form-container" data-cy="setup-form">
        <div class="form">
            <form @submit.prevent="submit">
                <div>
                    <object width="64" height="64" data="/icon.svg" />
                    <div style="font-size: 28px; font-weight: bold; margin-top: 5px;">
                        Dockge
                    </div>
                </div>

                <p class="mt-3">
                    {{ $t("Create your admin account") }}
                </p>

                <div class="mt-3 text-left">
                    <label for="language" class="field-label">{{ $t("Language") }}</label>
                    <select id="language" v-model="$root.language" class="select">
                        <option v-for="(lang, i) in $i18n.availableLocales" :key="`Lang${i}`" :value="lang">
                            {{ $i18n.messages[lang].languageName }}
                        </option>
                    </select>
                </div>

                <div class="mt-3 text-left">
                    <label for="floatingInput" class="field-label">{{ $t("Username") }}</label>
                    <input id="floatingInput" v-model="username" type="text" class="input" :placeholder="$t('Username')" required data-cy="username-input">
                </div>

                <div class="mt-3 text-left">
                    <label for="floatingPassword" class="field-label">{{ $t("Password") }}</label>
                    <input id="floatingPassword" v-model="password" type="password" class="input" :placeholder="$t('Password')" required data-cy="password-input">
                </div>

                <div class="mt-3 text-left">
                    <label for="repeat" class="field-label">{{ $t("Repeat Password") }}</label>
                    <input id="repeat" v-model="repeatPassword" type="password" class="input" :placeholder="$t('Repeat Password')" required data-cy="password-repeat-input">
                </div>

                <button class="w-100 btn action-btn is-primary mt-3 justify-content-center" type="submit" :disabled="processing" data-cy="submit-setup-form">
                    {{ $t("Create") }}
                </button>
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
            repeatPassword: "",
        };
    },
    watch: {

    },
    mounted() {
        // TODO: Check if it is a database setup

        this.$root.getSocket().emit("needSetup", (needSetup) => {
            if (! needSetup) {
                this.$router.push("/");
            }
        });
    },
    methods: {
        /**
         * Submit form data for processing
         * @returns {void}
         */
        submit() {
            this.processing = true;

            if (this.password !== this.repeatPassword) {
                this.$root.toastError("PasswordsDoNotMatch");
                this.processing = false;
                return;
            }

            this.$root.getSocket().emit("setup", this.username, this.password, (res) => {
                this.processing = false;
                this.$root.toastRes(res);

                if (res.ok) {
                    this.processing = true;

                    this.$root.login(this.username, this.password, "", () => {
                        this.processing = false;
                        this.$router.push("/");
                    });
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



.form {

    width: 100%;
    max-width: 330px;
    padding: 15px;
    margin: auto;
    text-align: center;
}
</style>
