import { t } from '../locale';
import { FieldText as Text } from '../FieldText';


export type PresentationProps = {
  visitId: string;
  collectionId: string;
  clientSecret: string;
  locationRef: string;
  onResult: (status: 'succeeded' | 'declined' | 'processing') => void;
};

export function TapPresentation(_props: PresentationProps) {
  return <Text>{t('Open this visit on the enrolled iPhone or Android phone to present the card.')}</Text>;
}
