import "react-native-macos";

declare module "react-native-macos" {
	interface TextProps {
		className?: string;
	}

	interface TextInputProps {
		className?: string;
	}
}

declare module "@legendapp/list" {
	interface LooseScrollViewProps {
		className?: string;
		contentContainerClassName?: string;
	}
}

