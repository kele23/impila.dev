import { createRouter, createWebHistory } from "vue-router";
import DashboardPage from "./pages/DashboardPage.vue";
import GatewayPage from "./pages/GatewayPage.vue";
import ConsolePage from "./pages/ConsolePage.vue";
import NodesPage from "./pages/NodesPage.vue";
import OAuthConsentPage from "./pages/OAuthConsentPage.vue";
import OpsPage from "./pages/OpsPage.vue";
import StackDetailPage from "./pages/StackDetailPage.vue";
import StacksIndexPage from "./pages/StacksIndexPage.vue";
import StacksLayout from "./pages/StacksLayout.vue";
import UsersPage from "./pages/UsersPage.vue";

export const router = createRouter({
    history: createWebHistory(),
    routes: [
        {
            path: "/",
            name: "dashboard",
            component: DashboardPage,
        },
        {
            path: "/stacks",
            component: StacksLayout,
            children: [
                {
                    path: "",
                    name: "stacks",
                    component: StacksIndexPage,
                },
                {
                    path: ":name",
                    name: "stack-detail",
                    component: StackDetailPage,
                },
            ],
        },
        {
            path: "/nodes",
            name: "nodes",
            component: NodesPage,
        },
        {
            path: "/pair",
            name: "pair",
            component: NodesPage,
        },
        {
            path: "/users",
            name: "users",
            component: UsersPage,
        },
        {
            path: "/ops",
            name: "ops",
            component: OpsPage,
        },
        {
            path: "/gateway",
            name: "gateway",
            component: GatewayPage,
        },
        {
            path: "/console",
            name: "console",
            component: ConsolePage,
        },
        {
            path: "/oauth/consent",
            name: "oauth-consent",
            component: OAuthConsentPage,
        },
        {
            path: "/:pathMatch(.*)*",
            redirect: "/",
        },
    ],
    scrollBehavior() {
        return {
            top: 0,
        };
    },
});
