'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useCallback } from 'react';
import { useForm } from 'react-hook-form';

import { DetailBreadcrumb } from '@/components/common/detail-breadcrumb';
import { useCustomHeaderRows } from '@/components/forms/shared/custom-header-rows';
import { NamespacedLink } from '@/components/namespaced-link';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { TrackedButton } from '@/components/ui/tracked-button';
import { useListReturnHref } from '@/lib/hooks/use-list-return-href';
import { useNamespacedNavigation } from '@/lib/hooks/use-namespaced-navigation';
import type { Model } from '@/lib/services';
import { useUpdateModelById } from '@/lib/services/models-hooks';
import { useNamespace } from '@/providers/NamespaceProvider';

import { ModelConfiguratorForm } from './model-configuration-form';
import type { DisabledFields } from './model-configuration-form-context';
import { ModelConfigurationFormContext } from './model-configuration-form-context';
import type { FormValues } from './schema';
import { createSchema } from './schema';
import {
  buildBaseUrlMode,
  createModelUpdateConfig,
  getBaseUrlState,
  getDefaultValuesForUpdate,
  getHeadersForUpdate,
  getSecretKeyRefsForUpdate,
  providerSupportsHeaders,
} from './utils';

const formId = 'model-update-form';

const disabledFields: DisabledFields = {
  name: true,
  provider: true,
};

type UpdateModelFormProps = {
  model: Model;
};

export function UpdateModelForm({ model }: UpdateModelFormProps) {
  const { push } = useNamespacedNavigation();
  const { readOnlyMode } = useNamespace();
  const modelsReturnHref = useListReturnHref('/models');

  const defaultValues = getDefaultValuesForUpdate(model);
  const baseUrlState = getBaseUrlState(model, model.provider);
  const baseUrlMode = buildBaseUrlMode(baseUrlState);
  const originalSecretRefs = getSecretKeyRefsForUpdate(model);
  const form = useForm<FormValues>({
    mode: 'onTouched',
    resolver: zodResolver(createSchema(baseUrlState.kind === 'literal')),
    defaultValues,
  });
  const headerRows = useCustomHeaderRows(getHeadersForUpdate(model));

  const handleSuccess = useCallback(() => {
    push('/models');
  }, [push]);

  const { mutateAsync, isPending } = useUpdateModelById();

  const onSubmit = (formValues: FormValues) => {
    const headers = providerSupportsHeaders(formValues.provider)
      ? headerRows.validate()
      : [];
    if (!headers) {
      return;
    }
    const config = createModelUpdateConfig(
      formValues,
      baseUrlMode,
      headers,
      originalSecretRefs,
    );
    mutateAsync({
      id: model.id,
      model: formValues.model,
      config,
    }).then(handleSuccess);
  };

  return (
    <ModelConfigurationFormContext.Provider
      value={{
        form,
        onSubmit,
        isSubmitPending: isPending,
        provider: defaultValues.provider,
        disabledFields,
        formId,
        initialAzureAuthMethod:
          defaultValues.provider === 'azure'
            ? defaultValues.azureAuthMethod
            : undefined,
        initialBedrockAuthMethod:
          defaultValues.provider === 'bedrock'
            ? defaultValues.bedrockAuthMethod
            : undefined,
        baseUrlState,
        headerRows,
      }}>
      <div className="content-shell flex min-h-0 w-full flex-1 flex-col gap-5 overflow-hidden">
        <header className="flex flex-none flex-col gap-4">
          <div className="flex items-center justify-between">
            <DetailBreadcrumb
              backHref="/models"
              backLabel="Models"
              current={model.id}
            />
            <div className="flex items-center gap-2">
              <NamespacedLink href={modelsReturnHref}>
                <Button variant="outline">Cancel</Button>
              </NamespacedLink>
              <TrackedButton
                type="submit"
                form={formId}
                disabled={isPending || readOnlyMode}
                trackingEvent="update_model_clicked"
                trackingProperties={{ modelId: model.id }}>
                {isPending && <Spinner className="mr-2 h-4 w-4" />}
                {isPending ? 'Updating Model...' : 'Update Model'}
              </TrackedButton>
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <h1 className="text-fg-primary text-xl leading-7">
              Update Model: {model.id}
            </h1>
            <p className="text-fg-secondary text-sm leading-5 tracking-[-0.028px]">
              Update the information for the model.
            </p>
          </div>
        </header>
        <div className="flex min-h-0 flex-1 overflow-auto pb-2 pl-px">
          <div className="flex w-[576px] flex-col">
            <ModelConfiguratorForm />
          </div>
        </div>
      </div>
    </ModelConfigurationFormContext.Provider>
  );
}
