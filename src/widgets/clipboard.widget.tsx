import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import clsx from "clsx";
import { FileIcon } from "components/FileIcon";
import { Key } from "components/Key";
import { LoadingBar } from "components/LoadingBar";
import { MainInput } from "components/MainInput";
import { solNative } from "lib/SolNative";
import { observer } from "mobx-react-lite";
import { type FC, useEffect, useRef, useState } from "react";
import {
	Image,
	Linking,
	ScrollView,
	StyleSheet,
	Text,
	TouchableOpacity,
	TouchableWithoutFeedback,
	View,
	type ViewStyle,
} from "react-native";
import { useStore } from "store";
import type { PasteItem } from "stores/clipboard.store";

interface Props {
	style?: ViewStyle;
	className?: string;
}

const MAX_PREVIEW_LENGTH = 5000;
const CLIPBOARD_LIST_WIDTH = 256;
const LIST_CONTENT_PADDING = 6;
const DEFAULT_ROW_HEIGHT = 40;

function truncateText(text: string | undefined | null): string {
	if (!text) return "";
	if (text.length <= MAX_PREVIEW_LENGTH) return text;
	return `${text.slice(0, MAX_PREVIEW_LENGTH)}\n\n... (${text.length.toLocaleString()} chars total)`;
}

function isImageUrl(url: string | null | undefined) {
	if (!url) {
		return false;
	}
	const lowercaseUrl = url.toLowerCase();
	return (
		lowercaseUrl.includes(".png") ||
		lowercaseUrl.includes(".jpg") ||
		lowercaseUrl.includes(".jpeg") ||
		lowercaseUrl.includes(".tif") ||
		lowercaseUrl.includes(".tiff")
	);
}

function isHttpUrl(text: string | null | undefined): boolean {
	if (!text) return false;
	const trimmed = text.trim();
	return /^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(trimmed);
}

function toFileUri(path: string) {
	return encodeURI(`file://${path}`);
}

const RenderItem = observer(
	({
		item,
		index,
		onRowLayout,
	}: {
		item: PasteItem;
		index: number;
		onRowLayout: (height: number) => void;
	}) => {
		const store = useStore();
		const selectedIndex = store.ui.selectedIndex;
		const isActive = index === selectedIndex;

		const handlePress = () => {
			if (store.keystroke.isPasting) return;
			if (isActive) {
				// If row is already selected, clicking it again pastes it immediately
				store.clipboard.pasteItem(item);
			} else {
				// If row is not selected, clicking it selects it so full content can be viewed
				store.ui.setSelectedIndex(index);
			}
		};

		return (
			<TouchableOpacity
				disabled={store.keystroke.isPasting}
				onPress={handlePress}
				onLayout={(event) =>
					onRowLayout(event.nativeEvent.layout.height)
				}
				className={clsx("items-center flex-row rounded gap-2 p-2", {
					"bg-accent": isActive,
					"opacity-80": !isActive,
				})}
			>
				{isImageUrl(item.url) ? (
					<Image
						source={{ uri: toFileUri(item.url as string) }}
						className="h-6 w-6 rounded"
						resizeMode="cover"
					/>
				) : (
					<FileIcon
						url={decodeURIComponent(
							item.bundle?.replace("file://", "") ??
								item.url?.replace("file://", "") ??
								"",
						)}
						className="h-6 w-6"
					/>
				)}

				<Text
					className={clsx("text-xs text flex-1", {
						"text-white": isActive,
					})}
					numberOfLines={1}
				>
					{item.text.trim()}
				</Text>
			</TouchableOpacity>
		);
	},
);

export const ClipboardWidget: FC<Props> = observer(() => {
	const store = useStore();
	const data = store.clipboard.clipboardItems;
	const selectedIndex = store.ui.selectedIndex;
	const listRef = useRef<LegendListRef | null>(null);
	const scrollOffsetRef = useRef<number>(0);
	const listViewportRef = useRef({ top: 0, height: 0 });
	const rowHeightRef = useRef(DEFAULT_ROW_HEIGHT);
	const skipNextSelectionScrollRef = useRef<number | null>(null);
	const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
	const [contextMenuSize, setContextMenuSize] = useState({ width: 0, height: 0 });

	const [contextMenu, setContextMenu] = useState<{
		x: number;
		y: number;
		item: PasteItem;
		index: number;
	} | null>(null);

	useEffect(() => {
		const skipIndex = skipNextSelectionScrollRef.current;
		skipNextSelectionScrollRef.current = null;

		if (data.length > 0 && selectedIndex < data.length) {
			if (skipIndex === selectedIndex) return;

			listRef.current?.scrollToIndex({
				index: store.ui.selectedIndex,
				viewOffset: 80,
			});
		}
	}, [selectedIndex, data.length, store.ui.selectedIndex]);

	const contextMenuRef = useRef<typeof contextMenu>(null);
	contextMenuRef.current = contextMenu;

	useEffect(() => {
		const hideSub = solNative.addListener("onHide", () => {
			setContextMenu(null);
		});

		const keyDownSub = solNative.addListener(
			"keyDown",
			(event: { keyCode: number }) => {
				if (event.keyCode === 53 && contextMenuRef.current) {
					setContextMenu(null);
				}
			},
		);

		const rightClickSub = solNative.addListener(
			"onRightClick",
			(event: { x: number; y: number }) => {
				const { x, y } = event;

				let targetIndex = store.ui.selectedIndex;
				const listViewport = listViewportRef.current;
				if (
					x >= 0 &&
					x <= CLIPBOARD_LIST_WIDTH &&
					y >= listViewport.top &&
					y <= listViewport.top + listViewport.height
				) {
					const relativeY =
						y -
						listViewport.top +
						scrollOffsetRef.current -
						LIST_CONTENT_PADDING;
					const calculatedIndex = Math.floor(
						relativeY / rowHeightRef.current,
					);
					if (calculatedIndex >= 0 && calculatedIndex < data.length) {
						targetIndex = calculatedIndex;
					}
				}

				if (targetIndex === store.ui.selectedIndex) {
					skipNextSelectionScrollRef.current = null;
				} else {
					skipNextSelectionScrollRef.current = targetIndex;
					store.ui.setSelectedIndex(targetIndex);
				}

				if (data[targetIndex]) {
					setContextMenu({
						x,
						y,
						item: data[targetIndex],
						index: targetIndex,
					});
				}
			},
		);

		return () => {
			hideSub.remove();
			keyDownSub.remove();
			rightClickSub.remove();
		};
	}, [data, store.ui]);

	const contextMenuPosition = contextMenu
		? (() => {
				const margin = 20;
				const menuWidth = contextMenuSize.width || 220;
				const menuHeight = contextMenuSize.height || 160;
				if (containerSize.width === 0 || containerSize.height === 0) {
					return { left: contextMenu.x, top: contextMenu.y };
				}

				const maxLeft = Math.max(
					margin,
					containerSize.width - menuWidth - margin,
				);
				const maxTop = Math.max(
					margin,
					containerSize.height - menuHeight - margin,
				);
				const left = Math.min(Math.max(contextMenu.x, margin), maxLeft);
				const hasRoomBelow =
					contextMenu.y + menuHeight <= containerSize.height - margin;
				const top = hasRoomBelow
					? Math.min(Math.max(contextMenu.y, margin), maxTop)
					: Math.min(
							Math.max(contextMenu.y - menuHeight, margin),
							maxTop,
						);

				return { left, top };
			})()
		: null;

	return (
		<View
			className="flex-1 relative"
			onLayout={(event) => {
				const { width, height } = event.nativeEvent.layout;
				setContainerSize((previous) =>
					Math.abs(previous.width - width) < 0.5 &&
					Math.abs(previous.height - height) < 0.5
						? previous
						: { width, height },
				);
			}}
		>
			<View className="flex-row px-3">
				<MainInput placeholder="Search Pasteboard..." showBackButton />
			</View>
			<LoadingBar />
			<View
				className="flex-1 flex-row"
				onLayout={(event) => {
					const { y, height } = event.nativeEvent.layout;
					listViewportRef.current = { top: y, height };
				}}
			>
				<View className="w-64 h-full">
					<LegendList
						key={`${data.length}`}
						data={data}
						className="flex-1"
						contentContainerStyle={STYLES.contentContainer}
						ref={listRef}
						recycleItems
						onScroll={(e) => {
							scrollOffsetRef.current = e.nativeEvent.contentOffset.y;
						}}
						scrollEventThrottle={16}
						ListEmptyComponent={
							<View className="flex-1 justify-center items-center">
								<Text className="darker-text">[ ]</Text>
							</View>
						}
						renderItem={({ item, index }) => (
							<RenderItem
								item={item}
								index={index}
								onRowLayout={(height) => {
									if (height > 0) rowHeightRef.current = height;
								}}
							/>
						)}
					/>
				</View>
				<View className="flex-1 px-3 py-2">
					{!!data[selectedIndex] && (
						<ScrollView
							className="dark:bg-black/20 bg-white rounded-lg flex-1"
							contentContainerStyle={{ padding: 12 }}
						>
							{!data[selectedIndex].url && (
								<Text className="text-xs">
									{truncateText(data[selectedIndex]?.text)}
								</Text>
							)}

							{!!data[selectedIndex].url &&
								isImageUrl(data[selectedIndex].url) && (
									<View className="flex-1 items-center justify-center">
										<Image
											source={{
												uri: toFileUri(data[selectedIndex].url as string),
											}}
											style={{ width: "100%", height: 360 }}
											resizeMode="contain"
										/>
									</View>
								)}

							{!!data[selectedIndex].url &&
								!isImageUrl(data[selectedIndex].url) && (
									<View className="flex-1 w-full items-center justify-center">
										<FileIcon
											url={`file://${data[selectedIndex].url}`}
											className="h-20 w-20"
										/>
										<Text className="font-mono">
											{data[selectedIndex].text}
										</Text>
									</View>
								)}
						</ScrollView>
					)}
				</View>
			</View>

			{/* Shortcut bar at the bottom */}
			<View className="py-2 px-4 flex-row items-center justify-end gap-1 subBg border-t border-color">
				<Text className="text-xs darker-text mr-1">Copy</Text>
				<Key symbol={"⌘"} />
				<Key symbol={"C"} />
				<View className="mx-2" />
				<Text className="text-xs darker-text mr-1">Delete</Text>
				<Key symbol={"⇧"} />
				<Key symbol={"⌫"} />
				<View className="mx-2" />
				<Text className={"text-xs mr-1"}>Paste</Text>
				<Key symbol={"⏎"} primary />
			</View>

			{/* Right-click Context Menu Overlay */}
			{contextMenu && (
				<TouchableWithoutFeedback onPress={() => setContextMenu(null)}>
					<View className="absolute top-0 bottom-0 left-0 right-0 z-50">
						<TouchableWithoutFeedback onPress={(e) => e.stopPropagation?.()}>
							<View
								style={{
									position: "absolute",
									left: contextMenuPosition?.left ?? contextMenu.x,
									top: contextMenuPosition?.top ?? contextMenu.y,
									minWidth: 200,
									shadowColor: "#000",
									shadowOffset: { width: 0, height: 8 },
									shadowOpacity: 0.35,
									shadowRadius: 16,
									elevation: 10,
								}}
								onLayout={(event) => {
									const { width, height } = event.nativeEvent.layout;
									setContextMenuSize((previous) =>
										Math.abs(previous.width - width) < 0.5 &&
										Math.abs(previous.height - height) < 0.5
											? previous
											: { width, height },
									);
								}}
								className="bg-neutral-100 dark:bg-[#252528] rounded-xl border border-neutral-300 dark:border-neutral-700 p-1.5 gap-1"
							>
								{/* 1. Paste to Frontmost App */}
								<TouchableOpacity
									onPress={() => {
										const item = contextMenu.item;
										setContextMenu(null);
										store.clipboard.pasteItem(item);
									}}
									className="flex-row items-center justify-between px-2.5 py-1.5 rounded-md active:bg-accent"
								>
									<Text className="text-xs font-medium text-neutral-800 dark:text-neutral-200">
										Paste to Active App
									</Text>
									<View className="flex-row items-center gap-0.5">
										<Key symbol="⏎" primary />
									</View>
								</TouchableOpacity>

								{/* 2. Copy to Clipboard */}
								<TouchableOpacity
									onPress={() => {
										const item = contextMenu.item;
										setContextMenu(null);
										store.clipboard.copyToClipboard(item);
									}}
									className="flex-row items-center justify-between px-2.5 py-1.5 rounded-md active:bg-accent"
								>
									<Text className="text-xs font-medium text-neutral-800 dark:text-neutral-200">
										Copy to Clipboard
									</Text>
									<View className="flex-row items-center gap-0.5">
										<Key symbol="⌘" />
										<Key symbol="C" />
									</View>
								</TouchableOpacity>

								{/* 3. Open in Browser (if URL) */}
								{isHttpUrl(contextMenu.item.text) && (
									<TouchableOpacity
										onPress={() => {
											const text = contextMenu.item.text;
											setContextMenu(null);
											try {
												Linking.openURL(text.trim());
												solNative.hideWindow();
											} catch (_e) {}
										}}
										className="flex-row items-center justify-between px-2.5 py-1.5 rounded-md active:bg-accent"
									>
										<Text className="text-xs font-medium text-neutral-800 dark:text-neutral-200">
											Open in Browser
										</Text>
										<View className="flex-row items-center gap-0.5">
											<Key symbol="⌘" />
											<Key symbol="O" />
										</View>
									</TouchableOpacity>
								)}

								<View className="h-[1px] bg-neutral-200 dark:bg-neutral-700 my-0.5" />

								{/* 4. Delete Item */}
								<TouchableOpacity
									onPress={() => {
										const item = contextMenu.item;
										setContextMenu(null);
										store.clipboard.deleteItem(item);
									}}
									className="flex-row items-center justify-between px-2.5 py-1.5 rounded-md active:bg-red-500/20"
								>
									<Text className="text-xs font-medium text-red-500">
										Delete from History
									</Text>
									<View className="flex-row items-center gap-0.5">
										<Key symbol="⇧" />
										<Key symbol="⌫" />
									</View>
								</TouchableOpacity>
							</View>
						</TouchableWithoutFeedback>
					</View>
				</TouchableWithoutFeedback>
			)}
		</View>
	);
});

const STYLES = StyleSheet.create({
	contentContainer: {
		flexGrow: 1,
		paddingVertical: 6,
		paddingLeft: 8,
	},
});
