import { ThemedText as Text, ThemedView as View, ThemedTouchableOpacity as TouchableOpacity } from '../../contexts/AppearanceThemeContext';
import { useWindowDimensions } from 'react-native';

const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ#'.split('');

export const AlphabetIndex = ({
  onSelectLetter,
  compactOnShortScreens = false,
}: {
  onSelectLetter: (letter: string) => void;
  compactOnShortScreens?: boolean;
}) => (
  <AlphabetIndexRail onSelectLetter={onSelectLetter} compactOnShortScreens={compactOnShortScreens} />
);

const AlphabetIndexRail = ({
  onSelectLetter,
  compactOnShortScreens,
}: {
  onSelectLetter: (letter: string) => void;
  compactOnShortScreens: boolean;
}) => {
  const { height } = useWindowDimensions();
  const compact = compactOnShortScreens && height < 740;

  return (
    <View
      pointerEvents="box-none"
      style={{
        position: 'absolute',
        top: compact ? '28%' : '32.4%',
        bottom: compact ? '17%' : '23%',
        right: 1,
        width: 18,
        justifyContent: 'space-between',
        alignItems: 'center',
      }}
    >
      {letters.map((letter) => (
        <TouchableOpacity
          key={letter}
          onPress={() => onSelectLetter(letter)}
          accessibilityRole="button"
          accessibilityLabel={`Jump to ${letter}`}
          hitSlop={1}
        >
          <Text style={{ color: '#FA243C', fontSize: compact ? 10 : 11, lineHeight: compact ? 11 : 13, fontWeight: '700' }}>
            {letter}
          </Text>
        </TouchableOpacity>
      ))}
    </View>
  );
};
