/*
* Vencord, a Discord client mod
* Copyright (c) 2025 Vendicated and contributors*
* SPDX-License-Identifier: GPL-3.0-or-later
*/

import "./style.css";
import { definePluginSettings } from "@api/Settings";
import { Toasts, RestAPI, FluxDispatcher, RunningGameStore, ChannelStore, GuildChannelStore, GuildStore } from "@webpack/common";
import { findByPropsLazy } from "@webpack";
import definePlugin, { OptionType } from "@utils/types";
import { React } from "@webpack/common";
import { Button, Flex } from "@components/index";
import { addServerListElement, removeServerListElement, ServerListRenderPosition } from "@api/ServerList";
import { TooltipContainer } from "@components/TooltipContainer";

// Stores found using Vencord's finding utilities
let QuestsStore: any;
let ApplicationStreamingStore: any;

function findStores() {
    QuestsStore = findByPropsLazy("getQuest", "quests");
    ApplicationStreamingStore = findByPropsLazy("getStreamerActiveStreamMetadata");
}
findStores();

const HTTP = RestAPI;

let isRunning = false;

const settings = definePluginSettings({
    showInServerList: {
        type: OptionType.BOOLEAN,
        default: true,
        description: "Show the AutoQuest button at the top of the server list"
    }
});

async function startAutoQuests() {
    console.log("[AutoQuests] startAutoQuests initiated.");

    if (isRunning) {
        Toasts.show(Toasts.create("AutoQuests is already running!", "failure"));
        return;
    }

    try {
        const supportedTasks = ["WATCH_VIDEO", "PLAY_ON_DESKTOP", "STREAM_ON_DESKTOP", "PLAY_ACTIVITY", "WATCH_VIDEO_ON_MOBILE"];

        // Ensure stores are loaded. Since this is called on click, they should be ready.
        // We use the proxy but check if they actually have the expected data.
        const questsMap = QuestsStore?.quests;
        if (!questsMap) {
            console.error("[AutoQuests] QuestsStore.quests not found.", QuestsStore);
            Toasts.show(Toasts.create("Could not find QuestsStore. Please wait for Discord to load fully.", "failure"));
            return;
        }

        let quests = [...questsMap.values()].filter(x =>
            x.userStatus?.enrolledAt &&
            !x.userStatus?.completedAt &&
            new Date(x.config.expiresAt).getTime() > Date.now() &&
            supportedTasks.find(y => Object.keys((x.config.taskConfig ?? x.config.taskConfigV2).tasks).includes(y))
        );

        if (quests.length === 0) {
            Toasts.show(Toasts.create("You don't have any uncompleted quests!", "failure"));
            console.log("[AutoQuests] No active quests found matching requirements.");
            return;
        }

        isRunning = true;
        Toasts.show(Toasts.create(`Starting auto-completion for ${quests.length} quests...`, "success"));
        console.log(`[AutoQuests] Found ${quests.length} quests to complete.`);

        const isApp = typeof DiscordNative !== "undefined";

        const doJob = async () => {
            try {
                const quest = quests.pop();
                if (!quest) {
                    Toasts.show(Toasts.create("All supported quests completed!", "success"));
                    console.log("[AutoQuests] All jobs finished.");
                    isRunning = false;
                    return;
                }

                const pid = Math.floor(Math.random() * 30000) + 1000;
                const applicationId = quest.config?.application?.id;
                const applicationName = quest.config?.application?.name || "Game";
                const questName = quest.config?.messages?.questName || "Unknown Quest";
                const taskConfig = quest.config.taskConfig ?? quest.config.taskConfigV2;
                const taskName = supportedTasks.find(x => taskConfig.tasks[x] != null);

                if (!taskName || !applicationId) {
                    console.log(`[AutoQuests] Skipping ${questName}: Missing task or applicationId.`);
                    doJob();
                    return;
                }

                const targetData = taskConfig.tasks[taskName];
                const secondsNeeded = targetData.target;
                let secondsDone = quest.userStatus?.progress?.[taskName]?.value ?? 0;

                console.log(`[AutoQuests] Processing: ${questName} (${taskName}) - Progress: ${secondsDone}/${secondsNeeded}`);

                if (taskName === "WATCH_VIDEO" || taskName === "WATCH_VIDEO_ON_MOBILE") {
                    const maxFuture = 10, speed = 7, interval = 1;
                    const enrolledAt = new Date(quest.userStatus.enrolledAt).getTime();
                    let completed = false;

                    Toasts.show(Toasts.create(`Spoofing video for ${questName}...`, "message"));

                    const videoLoop = async () => {
                        while (true) {
                            const maxAllowed = Math.floor((Date.now() - enrolledAt) / 1000) + maxFuture;
                            const timestamp = secondsDone + speed;

                            if (maxAllowed >= timestamp) {
                                try {
                                    const res = await (HTTP as any).post({
                                        url: `/quests/${quest.id}/video-progress`,
                                        body: { timestamp: Math.min(secondsNeeded, timestamp + Math.random()) }
                                    });

                                    completed = res?.body?.completed_at != null || res?.body?.completedAt != null;
                                    secondsDone = Math.min(secondsNeeded, timestamp);
                                    console.log(`[AutoQuests] Video progress: ${secondsDone}/${secondsNeeded}`);

                                    // Dispatch to update Discord UI
                                    FluxDispatcher.dispatch({
                                        type: "QUESTS_SEND_VIDEO_PROGRESS_SUCCESS",
                                        questId: quest.id,
                                        ...res.body
                                    });
                                } catch (e) {
                                    console.error("[AutoQuests] Video progress error:", e);
                                    break;
                                }
                            }

                            if (secondsDone >= secondsNeeded || completed) break;
                            await new Promise(resolve => setTimeout(resolve, interval * 1000));
                        }

                        if (!completed && secondsDone >= secondsNeeded) {
                            try {
                                await HTTP.post({ url: `/quests/${quest.id}/video-progress`, body: { timestamp: secondsNeeded } });
                            } catch (e) { console.error("[AutoQuests] Final video prog error:", e); }
                        }

                        Toasts.show(Toasts.create(`${questName} completed!`, "success"));
                        doJob();
                    };
                    videoLoop();

                } else if (taskName === "PLAY_ON_DESKTOP") {
                    if (!isApp) {
                        Toasts.show(Toasts.create("Play quests require the Discord Desktop app.", "failure"));
                        doJob();
                        return;
                    }

                    try {
                        const res = await HTTP.get({ url: `/applications/public?application_ids=${applicationId}` });
                        const appData = res.body[0];
                        if (!appData) throw new Error("No app data found.");

                        const exeName = appData.executables?.find((x: any) => x.os === "win32")?.name?.replace(">", "") || "game.exe";

                        const fakeGame = {
                            cmdLine: `C:\\Program Files\\${appData.name}\\${exeName}`,
                            exeName,
                            exePath: `c:/program files/${appData.name.toLowerCase()}/${exeName}`,
                            hidden: false,
                            isLauncher: false,
                            id: applicationId,
                            name: appData.name,
                            pid: pid,
                            pidPath: [pid],
                            processName: appData.name,
                            start: Date.now(),
                        };

                        const realGames = RunningGameStore.getRunningGames();
                        const fakeGames = [fakeGame];
                        const originalGetRunningGames = RunningGameStore.getRunningGames;
                        const originalGetGameForPID = RunningGameStore.getGameForPID;

                        try {
                            RunningGameStore.getRunningGames = (() => fakeGames) as any;
                            RunningGameStore.getGameForPID = ((p: number) => fakeGames.find((x: any) => x.pid === p)) as any;
                        } catch (e) {
                            console.error("[AutoQuests] Patching RunningGameStore failed:", e);
                            Toasts.show(Toasts.create("Patch failed for Play quest.", "failure"));
                            doJob();
                            return;
                        }

                        FluxDispatcher.dispatch({ type: "RUNNING_GAMES_CHANGE", removed: realGames, added: [fakeGame], games: fakeGames });

                        const onHeartbeat = (data: any) => {
                            const progress = quest.config.configVersion === 1 ?
                                data.userStatus.streamProgressSeconds :
                                Math.floor(data.userStatus.progress.PLAY_ON_DESKTOP.value);

                            console.log(`[AutoQuests] Heartbeat progress: ${progress}/${secondsNeeded}`);

                            if (progress >= secondsNeeded) {
                                Toasts.show(Toasts.create(`${questName} completed!`, "success"));
                                RunningGameStore.getRunningGames = originalGetRunningGames;
                                RunningGameStore.getGameForPID = originalGetGameForPID;
                                FluxDispatcher.dispatch({ type: "RUNNING_GAMES_CHANGE", removed: [fakeGame], added: [], games: [] });
                                FluxDispatcher.unsubscribe("QUESTS_SEND_HEARTBEAT_SUCCESS", onHeartbeat);
                                doJob();
                            }
                        };

                        FluxDispatcher.subscribe("QUESTS_SEND_HEARTBEAT_SUCCESS", onHeartbeat);
                        Toasts.show(Toasts.create(`Spoofing ${applicationName}... Keep Discord open.`, "message"));

                    } catch (e) {
                        console.error("[AutoQuests] Play quest error:", e);
                        doJob();
                    }

                } else if (taskName === "STREAM_ON_DESKTOP") {
                    if (!isApp) {
                        Toasts.show(Toasts.create("Stream quests require the Discord Desktop app.", "failure"));
                        doJob();
                        return;
                    }

                    const originalGetMetadata = ApplicationStreamingStore.getStreamerActiveStreamMetadata;
                    try {
                        ApplicationStreamingStore.getStreamerActiveStreamMetadata = () => ({
                            id: applicationId,
                            pid,
                            sourceName: null
                        });
                    } catch (e) {
                        console.error("[AutoQuests] Patching StreamStore failed:", e);
                        Toasts.show(Toasts.create("Patch failed for Stream quest.", "failure"));
                        doJob();
                        return;
                    }

                    const onHeartbeat = (data: any) => {
                        const progress = quest.config.configVersion === 1 ?
                            data.userStatus.streamProgressSeconds :
                            Math.floor(data.userStatus.progress.STREAM_ON_DESKTOP.value);

                        console.log(`[AutoQuests] Heartbeat (Stream) progress: ${progress}/${secondsNeeded}`);

                        if (progress >= secondsNeeded) {
                            Toasts.show(Toasts.create(`${questName} completed!`, "success"));
                            ApplicationStreamingStore.getStreamerActiveStreamMetadata = originalGetMetadata;
                            FluxDispatcher.unsubscribe("QUESTS_SEND_HEARTBEAT_SUCCESS", onHeartbeat);
                            doJob();
                        }
                    };

                    FluxDispatcher.subscribe("QUESTS_SEND_HEARTBEAT_SUCCESS", onHeartbeat);
                    Toasts.show(Toasts.create(`Spoofing stream for ${applicationName}. Join a VC to progress.`, "message"));

                } else if (taskName === "PLAY_ACTIVITY") {
                    const sortedChannels = (ChannelStore as any).getSortedPrivateChannels?.() || [];
                    const allGuilds = (GuildChannelStore as any).getAllGuilds?.() || {};

                    let channelId = sortedChannels[0]?.id;
                    if (!channelId) {
                        const vocalGuild = Object.values(allGuilds).find((x: any) => x != null && x.VOCAL?.length > 0);
                        channelId = (vocalGuild as any)?.VOCAL[0]?.channel?.id;
                    }

                    if (!channelId) {
                        Toasts.show(Toasts.create("Could not find a channel for Activity Quest.", "failure"));
                        doJob();
                        return;
                    }

                    const streamKey = `call:${channelId}:1`;
                    Toasts.show(Toasts.create(`Starting activity heartbeat for ${questName}...`, "message"));

                    const heartbeatLoop = async () => {
                        while (true) {
                            try {
                                const res = await HTTP.post({
                                    url: `/quests/${quest.id}/heartbeat`,
                                    body: { stream_key: streamKey, terminal: false }
                                });

                                // Dispatch to update Discord UI
                                FluxDispatcher.dispatch({
                                    type: "QUESTS_SEND_HEARTBEAT_SUCCESS",
                                    questId: quest.id,
                                    ...res.body
                                });

                                const progress = res.body.progress.PLAY_ACTIVITY.value;
                                console.log(`[AutoQuests] Activity progress: ${progress}/${secondsNeeded}`);

                                if (progress >= secondsNeeded) {
                                    await HTTP.post({
                                        url: `/quests/${quest.id}/heartbeat`,
                                        body: { stream_key: streamKey, terminal: true }
                                    });
                                    Toasts.show(Toasts.create(`${questName} completed!`, "success"));
                                    break;
                                }
                            } catch (e) {
                                console.error("[AutoQuests] Activity heartbeat error:", e);
                                break;
                            }
                            await new Promise(resolve => setTimeout(resolve, 20 * 1000));
                        }
                        doJob();
                    };
                    heartbeatLoop();
                }
            } catch (jobError) {
                console.error("[AutoQuests] Error in doJob:", jobError);
                isRunning = false;
            }
        };

        doJob();
    } catch (err) {
        console.error("[AutoQuests] FATAL ERROR in startAutoQuests:", err);
        Toasts.show(Toasts.create("AutoQuests encountered a fatal error!", "failure"));
        isRunning = false;
    }
}

const QuestIcon = () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
    </svg>
);

const QuestOrb = () => {
    const [running, setRunning] = React.useState(isRunning);

    React.useEffect(() => {
        const interval = setInterval(() => setRunning(isRunning), 500);
        return () => clearInterval(interval);
    }, []);

    return (
        <div className="vc-autoquest-orb-container">
            <TooltipContainer text="Start AutoQuests">
                <div
                    className={`vc-autoquest-orb ${running ? "running" : ""}`}
                    onClick={() => {
                        if (!isRunning) startAutoQuests();
                        else Toasts.show(Toasts.create("AutoQuests is already running!", "failure"));
                    }}
                >
                    <QuestIcon />
                </div>
            </TooltipContainer>
        </div>
    );
};

export default definePlugin({
    name: "AutoQuests",
    description: "Automatically completes active Discord Quests.",
    authors: [{ name: "Al Sheikh Aminul Islam", id: 831924905200975922n }],
    settings,
    dependencies: ["ServerListAPI"],

    start() {
        if (settings.store.showInServerList) {
            addServerListElement(ServerListRenderPosition.Above, QuestOrb);
        }
    },

    stop() {
        removeServerListElement(ServerListRenderPosition.Above, QuestOrb);
    },

    commands: [
        {
            name: "autoquests",
            description: "Start auto-completing quests",
            execute: () => {
                startAutoQuests();
            }
        }
    ],

    settingsTab: () => {
        const [running, setRunning] = React.useState(isRunning);

        React.useEffect(() => {
            const interval = setInterval(() => {
                if (isRunning !== running) setRunning(isRunning);
            }, 200);
            return () => clearInterval(interval);
        }, [running]);

        return (
            <Flex flexDirection="column" gap={10} style={{ padding: "10px" }}>
                <div style={{ color: "var(--text-normal)", marginBottom: "10px" }}>
                    Auto-complete all your active Discord quests with one click.
                </div>
                <Button
                    variant={running ? "secondary" : "positive"}
                    onClick={startAutoQuests}
                    style={{ width: "100%" }}
                    disabled={running}
                >
                    {running ? "Running..." : "Start Auto-Completing Quests"}
                </Button>
            </Flex>
        );
    }
});
