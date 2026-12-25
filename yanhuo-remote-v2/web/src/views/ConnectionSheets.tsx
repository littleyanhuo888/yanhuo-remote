import { useState, type ComponentProps } from 'react';
import type { ConnectionSettings } from '../lib/api';
import { loadConnectionSettings } from '../lib/storage';
import { initialMode, hasConnectHash } from '../lib/navigation';
import ConnectSheet from './ConnectSheet';
import PairSheet from './PairSheet';

export function useConnectionState() {
  const [settings, setSettings] = useState<ConnectionSettings>(
    loadConnectionSettings,
  );
  const [mode, setMode] = useState<'demo' | 'real'>(initialMode);
  const [connectOpen, setConnectOpen] = useState(hasConnectHash);
  const [pairOpen, setPairOpen] = useState(false);
  return {
    settings,
    setSettings,
    mode,
    setMode,
    connectOpen,
    setConnectOpen,
    pairOpen,
    setPairOpen,
  };
}

type Props = ComponentProps<typeof ConnectSheet> & {
  pairOpen: boolean;
  closePair: () => void;
};
export function ConnectionSheets({ pairOpen, closePair, ...connect }: Props) {
  return (
    <>
      <ConnectSheet {...connect} />
      <PairSheet
        open={pairOpen}
        settings={connect.settings}
        onClose={closePair}
      />
    </>
  );
}
