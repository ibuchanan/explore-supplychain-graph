# CDCC 2.0: MB-Xray to SAG-Xray

<!-- cspell:words CDCC Workdown -->

December 2026

## Project Summary

The need to demonstrate end-to-end traceability stems from technical
compliance requirements.

The tables describe the Xray-to-Xray use case, not the Workdown export
allowlist. The [Workdown source profiles](workdown-spec.md#jira-test-work-item-profiles)
define the standalone Jira snapshots, which do not require Xray ownership or
include Xray-specific traceability fields or relationships.

## Mapping List (I)

| Jira Xray Component | Jira Xray Field / Item | Remarks                                     |
| ------------------- | ---------------------- | ------------------------------------------- |
| Test                | key                    | IDs shall be mapped                         |
| Test                | summary                | 1:1 Mapping                                 |
| Test                | description            | 1:1 Mapping                                 |
| Test                | priority               | 1:1 Mapping or value translation            |
| Test                | requirement ID/s       | Xray-Test „requirement ID/s“ : String field |
| Test                | assignee               | 1:1 Mapping or value translation            |
| Test                | status                 | Mapping of status values necessary          |
| Test                | attachments            | Files has to be stored                      |
| TestStep            | order                  | Mapping process necessary                   |
| TestStep            | action                 | 1:1 Mapping                                 |
| TestStep            | data                   | 1:1 Mapping                                 |
| TestStep            | expectedResult         | 1:1 Mapping                                 |
| TestStep            | attachments            | Files has to be stored                      |

## Mapping List (II)

| Jira Xray Component | Jira Xray Field / Item | Remarks                            |
| ------------------- | ---------------------- | ---------------------------------- |
| Test Set            | key                    | IDs shall be mapped                |
| Test Set            | summary                | 1:1 Mapping                        |
| Test Set            | description            | 1:1 Mapping                        |
| Test Set            | priority               | 1:1 Mapping or value translation   |
| Test Set            | assignee               | 1:1 Mapping or value translation   |
| Test Set            | status                 | Mapping of status values necessary |
| Test Set            | attachments            | Files has to be stored             |
| Test Plan           | key                    | IDs shall be mapped                |
| Test Plan           | summary                | 1:1 Mapping                        |
| Test Plan           | description            | 1:1 Mapping                        |
| Test Plan           | assignee               | 1:1 Mapping or value translation   |
| Test Plan           | status                 | Mapping of status values necessary |
| Test Plan           | Due date               | 1:1 Mapping                        |
| Test Plan           | Subtasks               | List of subtasks                   |
| Test Plan           | Tests                  | List of Tests                      |
| Test Plan           | Test Executions        | List of Test Executions            |
| Test Plan           | Sprint                 | 1:1 Mapping or value translation   |

## Mapping List (III)

| Jira Xray Component | Jira Xray Field / Item | Remarks                                                  |
| ------------------- | ---------------------- | -------------------------------------------------------- |
| Test Execution      | key                    | IDs shall be mapped                                      |
| Test Execution      | summary                | 1:1 Mapping                                              |
| Test Execution      | description            | 1:1 Mapping                                              |
| Test Execution      | assignee               | 1:1 Mapping or value translation                         |
| Test Execution      | sprint                 | Xray-Test Execution „SPRINT“ : String field              |
| Test Execution      | status                 | Mapping of status values necessary                       |
| Test Execution      | attachments            | Files has to be stored                                   |
| Test Execution      | updated                | Ensure format matching                                   |
| Test Execution      | Sprint                 | 1:1 Mapping or value translation                         |
| Test Execution      | comment                | 1:1 Mapping                                              |
| Test Run            | comment                | 1:1 Mapping                                              |
| Test Run            | execution Defects      | Defect information has to be stored                      |
| Test Run            | execution Evidence     | Files has to be stored                                   |
| Test Run            | execution Status       | Mapping of status values necessary (Pass, Fail, Blocked) |
| Test Run            | actual Result          | 1:1 Mapping                                              |

## Mapping List (IV)

| Jira Xray Component | Jira Xray Field / Item            | Remarks                            |
| ------------------- | --------------------------------- | ---------------------------------- |
| Bug                 | key                               | IDs shall be mapped                |
| Bug                 | summary                           | 1:1 Mapping                        |
| Bug                 | description                       | 1:1 Mapping                        |
| Bug                 | assignee                          | 1:1 Mapping or value translation   |
| Bug                 | priority                          | 1:1 Mapping                        |
| Bug                 | status                            | Mapping of status values necessary |
| Bug                 | attachments                       | Files has to be stored             |
| Bug                 | comment                           | 1:1 Mapping                        |
| Bug                 | Additional fields to be defined … | …                                  |
|                     |                                   |                                    |
