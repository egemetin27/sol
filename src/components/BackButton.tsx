import { Assets } from "assets";
import clsx from "clsx";
import { useBoolean } from "hooks";
import { observer } from "mobx-react-lite";
import React, { type FC } from "react";
import {
	Image,
	TouchableOpacity,
	type TouchableOpacityProps,
	useColorScheme,
	View,
} from "react-native";
import { useStore } from "store";

type Props = {} & TouchableOpacityProps;

export const BackButton: FC<Props> = observer((props) => {
	const [hovered, hoverOn, hoverOff] = useBoolean();
	const colorScheme = useColorScheme();
	return (
		<TouchableOpacity
			className="w-6"
			onMouseEnter={hoverOn}
			onMouseLeave={hoverOff}
			{...props}
			// @ts-expect-error
			enableFocusRing={false}
		>
			<View
				className={clsx("h-6 w-6 items-center justify-center rounded", {
					"bg-transparent": !hovered,
					"bg-accent": hovered,
				})}
			>
				<Image
					source={Assets.ArrowLeftWhite}
					tintColor={colorScheme === "dark" ? "white" : "black"}
					className="h-6 w-6"
					resizeMode="contain"
				/>
			</View>
		</TouchableOpacity>
	);
});
