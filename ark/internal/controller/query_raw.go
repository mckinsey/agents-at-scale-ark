package controller

import (
	"trpc.group/trpc-go/trpc-a2a-go/protocol"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
)

var StoreQueryRaw = true

func rawIfStored(raw string) string {
	if !StoreQueryRaw {
		return ""
	}
	return raw
}

func newDoneResponse(target arkv1alpha1.QueryTarget, responseText string, engineMeta engineResponseMeta) *arkv1alpha1.Response {
	rawJSON := engineMeta.MessagesRaw
	if rawJSON == "" {
		rawJSON = buildFallbackRaw(responseText)
	}

	response := &arkv1alpha1.Response{
		Target:  target,
		Content: responseText,
		Raw:     rawIfStored(rawJSON),
		Phase:   statusDone,
	}

	if engineMeta.A2AContextID != "" || engineMeta.A2ATaskID != "" {
		response.A2A = &arkv1alpha1.A2AMetadata{
			ContextID: engineMeta.A2AContextID,
			TaskID:    engineMeta.A2ATaskID,
		}
	}

	return response
}

func newInputRequiredResponse(target arkv1alpha1.QueryTarget, responseText string, task *protocol.Task) *arkv1alpha1.Response {
	return &arkv1alpha1.Response{
		Target:  target,
		Content: responseText,
		Raw:     rawIfStored("{}"),
		Phase:   statusInputRequired,
		A2A: &arkv1alpha1.A2AMetadata{
			ContextID: task.ContextID,
			TaskID:    task.ID,
		},
	}
}
