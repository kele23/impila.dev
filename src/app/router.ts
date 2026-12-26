import { createRouter, createWebHistory } from "vue-router";
import DashboardPage from "./pages/DashboardPage.vue";
import NodesPage from "./pages/NodesPage.vue";
import StackDetailPage from "./pages/StackDetailPage.vue";
import StacksIndexPage from "./pages/StacksIndexPage.vue";
import StacksLayout from "./pages/StacksLayout.vue";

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
